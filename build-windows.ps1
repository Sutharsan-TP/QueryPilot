param([string]$Python = "python", [string]$MakeNsis = "makensis")
$ErrorActionPreference = "Stop"
Push-Location $PSScriptRoot
try {
    & $Python -m PyInstaller --noconfirm --additional-hooks-dir windows-hooks --onefile --windowed --name QueryPilot --add-data "web;web" desktop.py
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed." }
    & $MakeNsis windows-setup.nsi
    if ($LASTEXITCODE -ne 0) { throw "Installer build failed." }
} finally {
    Pop-Location
}
