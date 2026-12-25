using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

class GameFinLauncher
{
    [STAThread]
    static void Main(string[] args)
    {
        try
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string ps1 = Path.Combine(exeDir, "GameFin-Duo.ps1");
            if (!File.Exists(ps1))
            {
                MessageBox.Show(
                    "No se encontro GameFin-Duo.ps1 en:\n" + exeDir + "\n\nAsegurate de descomprimir todo el ZIP antes de abrir GameFin-Duo.exe.",
                    "GameFin Duo",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            var psi = new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + ps1 + "\"",
                WorkingDirectory = exeDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden
            };
            Process.Start(psi);
        }
        catch (Exception ex)
        {
            MessageBox.Show(
                "Error iniciando GameFin Duo:\n" + ex.Message,
                "GameFin Duo",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
        }
    }
}
