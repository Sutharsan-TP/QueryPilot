Unicode True
Name "QueryPilot"
OutFile "dist\QueryPilot-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\QueryPilot"
RequestExecutionLevel user
Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

!include "FileFunc.nsh"
Var VerifyOnly

Function .onInit
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/VERIFYONLY" $1
  IfErrors normal
  StrCpy $VerifyOnly "yes"
  InitPluginsDir
  StrCpy $INSTDIR "$PLUGINSDIR\verify"
  normal:
FunctionEnd

Section "QueryPilot"
  SetOutPath "$INSTDIR"
  File "dist\QueryPilot.exe"
  StrCmp $VerifyOnly "yes" 0 install
  ExecWait '"$INSTDIR\QueryPilot.exe" --verify-bundle' $0
  IfErrors failed
  SetErrorLevel $0
  Quit
  failed:
  SetErrorLevel 1
  Quit
  install:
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
