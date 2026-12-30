param([string]$Python = "python", [string]$MakeNsis = "makensis")
$ErrorActionPreference = "Stop"
Push-Location $PSScriptRoot
try {
    & $Python -m PyInstaller --noconfirm --additional-hooks-dir windows-hooks --onefile --windowed --name QueryPilot --add-data "web;web" desktop.py
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed." }
    & $MakeNsis windows-setup.nsi
    if ($LASTEXITCODE -ne 0) { throw "Installer build failed." }
    $check = Start-Process -FilePath "$PSScriptRoot\dist\QueryPilot-Setup.exe" -ArgumentList "/S", "/VERIFYONLY" -WindowStyle Hidden -PassThru -Wait
    if ($check.ExitCode -ne 0) { throw "Packaged application verification failed." }
} finally {
    Pop-Location
}
