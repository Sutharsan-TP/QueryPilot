Unicode True
Name "QueryPilot"
OutFile "dist\QueryPilot-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\QueryPilot"
RequestExecutionLevel user
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "QueryPilot"
  SetOutPath "$INSTDIR"
  File "dist\QueryPilot.exe"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\QueryPilot.lnk" "$INSTDIR\QueryPilot.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\QueryPilot" "DisplayName" "QueryPilot"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\QueryPilot" "UninstallString" '"$INSTDIR\Uninstall.exe"'
SectionEnd

Section "Uninstall"
  Delete "$SMPROGRAMS\QueryPilot.lnk"
  Delete "$INSTDIR\QueryPilot.exe"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\QueryPilot"
SectionEnd
