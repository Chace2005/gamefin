param(
  [Parameter(Mandatory=$true)][ValidateSet("set","restore")][string]$Action,
  [int]$Width = 1280,
  [int]$Height = 720,
  [int]$Fps = 60
)

$ErrorActionPreference = "SilentlyContinue"
$StateDir = Join-Path $env:USERPROFILE ".gamefin"
$StateFile = Join-Path $StateDir "prev-display.json"

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public class GameFinDisplay {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct DEVMODE {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmDeviceName;
        public short dmSpecVersion;
        public short dmDriverVersion;
        public short dmSize;
        public short dmDriverExtra;
        public int dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public int dmDisplayOrientation;
        public int dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel;
        public int dmPelsWidth;
        public int dmPelsHeight;
        public int dmDisplayFlags;
        public int dmDisplayFrequency;
        public int dmICMMethod;
        public int dmICMIntent;
        public int dmMediaType;
        public int dmDitherType;
        public int dmReserved1;
        public int dmReserved2;
        public int dmPanningWidth;
        public int dmPanningHeight;
    }

    public const int ENUM_CURRENT_SETTINGS = -1;
    public const int DM_PELSWIDTH = 0x80000;
    public const int DM_PELSHEIGHT = 0x100000;
    public const int DM_DISPLAYFREQUENCY = 0x400000;

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    public static extern bool EnumDisplaySettings(string deviceName, int modeNum, ref DEVMODE devMode);

    [DllImport("user32.dll", CharSet = CharSet.Ansi)]
    public static extern int ChangeDisplaySettings(ref DEVMODE devMode, int flags);

    public static DEVMODE GetCurrent() {
        DEVMODE dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        EnumDisplaySettings(null, ENUM_CURRENT_SETTINGS, ref dm);
        return dm;
    }

    public static int SetMode(int w, int h, int hz) {
        DEVMODE dm = GetCurrent();
        dm.dmPelsWidth = w;
        dm.dmPelsHeight = h;
        dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
        if (hz > 0) {
            dm.dmDisplayFrequency = hz;
            dm.dmFields |= DM_DISPLAYFREQUENCY;
        }
        int res = ChangeDisplaySettings(ref dm, 0);
        if (res != 0 && hz > 0) {
            // Retry without forcing Hz if monitor doesn't expose exact refresh rate
            dm.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
            res = ChangeDisplaySettings(ref dm, 0);
        }
        return res;
    }
}
"@

if ($Action -eq "set") {
  New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
  if (-not (Test-Path $StateFile)) {
    $cur = [GameFinDisplay]::GetCurrent()
    @{ width = $cur.dmPelsWidth; height = $cur.dmPelsHeight; fps = $cur.dmDisplayFrequency } | ConvertTo-Json | Set-Content -Path $StateFile -Encoding UTF8
  }
  if ($Width -gt 0 -and $Height -gt 0) {
    [void][GameFinDisplay]::SetMode($Width, $Height, $Fps)
  }
} elseif ($Action -eq "restore") {
  if (Test-Path $StateFile) {
    $prev = Get-Content -Path $StateFile -Raw | ConvertFrom-Json
    if ($prev.width -gt 0 -and $prev.height -gt 0) {
      [void][GameFinDisplay]::SetMode([int]$prev.width, [int]$prev.height, [int]$prev.fps)
    }
    Remove-Item -Force $StateFile
  }
}
