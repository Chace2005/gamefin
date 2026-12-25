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
Copy-Item (Join-Path $Root "client\*.mjs") (Join-Path $Stage "client\")
Copy-Item (Join-Path $Root "client\package.json") (Join-Path $Stage "client\")
Copy-Item -Recurse (Join-Path $Root "client\node_modules") (Join-Path $Stage "client\node_modules")
Copy-Item (Join-Path $Root "appimage\gamefin-duo.png") (Join-Path $Stage "gamefin-duo.png")

Copy-Item (Join-Path $Root "windows\GameFin-Duo.vbs") $Stage
Copy-Item (Join-Path $Root "windows\GameFin-Duo.ps1") $Stage
Copy-Item (Join-Path $Root "windows\display-res.ps1") $Stage

# Wrap 256x256 PNG into a valid Windows .ico (Vista+ PNG-in-ICO format)
$PngBytes = [System.IO.File]::ReadAllBytes((Join-Path $Root "appimage\gamefin-duo.png"))
$IcoPath = Join-Path $Stage "gamefin-duo.ico"
$ms = New-Object System.IO.MemoryStream
$bw = New-Object System.IO.BinaryWriter($ms)
$bw.Write([UInt16]0)                 # Reserved
$bw.Write([UInt16]1)                 # Type: 1 = ICO
$bw.Write([UInt16]1)                 # Image count: 1
$bw.Write([Byte]0)                   # Width: 0 = 256px
$bw.Write([Byte]0)                   # Height: 0 = 256px
$bw.Write([Byte]0)                   # Color palette
$bw.Write([Byte]0)                   # Reserved
$bw.Write([UInt16]1)                 # Color planes
$bw.Write([UInt16]32)                # Bits per pixel
$bw.Write([UInt32]$PngBytes.Length)  # Image size
$bw.Write([UInt32]22)                # Offset (6 + 16)
$bw.Write($PngBytes)
$bw.Flush()
[System.IO.File]::WriteAllBytes($IcoPath, $ms.ToArray())
$bw.Dispose()
$ms.Dispose()

# Compile native GameFin-Duo.exe (WinExe, no console window, embedded GameFin icon)
$Csc = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $Csc)) {
  $Csc = Join-Path $env:WINDIR "Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (Test-Path $Csc) {
  $CsSource = Join-Path $Root "windows\GameFinLauncher.cs"
  $OutExe = Join-Path $Stage "GameFin-Duo.exe"
  & $Csc /nologo /target:winexe /optimize+ /r:System.Windows.Forms.dll "/win32icon:$IcoPath" "/out:$OutExe" "$CsSource"
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to compile GameFin-Duo.exe (exit code $LASTEXITCODE)"
  }
  Write-Host "Compiled native launcher: $OutExe"
} else {
  Write-Warning "csc.exe not found; skipping GameFin-Duo.exe build"
}

if (Test-Path $OutZip) { Remove-Item -Force $OutZip }
Compress-Archive -Path "$Stage\*" -DestinationPath $OutZip -CompressionLevel Optimal
Write-Host "Built: $OutZip"
