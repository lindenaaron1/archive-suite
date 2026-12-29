; Archive Suite Helper for Windows: the installer.
;
; Installs for the signed-in user only and never asks for an administrator. It puts three things on the computer:
;   the program folder (Node.js as its makers ship it, the helper's one script, the licences),
;   one entry in the Start menu,
;   one entry under "Installed apps", which removes all of it again.
; The background task, the notes and the protected secrets are made later by the helper itself, when the person
; connects it with an archive, and the helper takes them away again when it is uninstalled.
;
; Switches for a silent installation:  /S   /D=C:\some\folder   /DATA=C:\folder\for\the\helper's\notes
;
; makensis gets: /DVERSION=1.0.0  /DPROGRAM=<folder with the files>  /DOUT=<the installer to write>

Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"

!define NAME "Archive Suite Helper"
!define UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\ArchiveSuiteHelper"
!define QUIET "--disable-warning=ExperimentalWarning"

Name "${NAME}"
OutFile "${OUT}"
InstallDir "$LOCALAPPDATA\Programs\${NAME}"
InstallDirRegKey HKCU "${UNINSTALL}" "InstallLocation"
BrandingText "${NAME} ${VERSION}"
ShowInstDetails nevershow
ShowUninstDetails nevershow

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "${NAME} Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "MIT licence. Open source."

!define MUI_ICON "${PROGRAM}\helper.ico"
!define MUI_UNICON "${PROGRAM}\helper.ico"
!define MUI_WELCOMEPAGE_TITLE "${NAME}"
!define MUI_WELCOMEPAGE_TEXT "This small program keeps a copy of your iPhone messages in your own archive.$\r$\n$\r$\nIt reads the backups that Apple's own program makes of your iPhone on this computer. It only reads. It never changes a backup and never sends or deletes a message.$\r$\n$\r$\nIt is installed for you alone and needs no administrator. When it is installed, a page opens in your browser and shows the next steps."
!define MUI_FINISHPAGE_TITLE "Installed"
!define MUI_FINISHPAGE_TEXT "The helper is installed.$\r$\n$\r$\nIts page opens in your browser now. Paste the line from the web page of your archive there, and follow the steps.$\r$\n$\r$\nYou find the page again any time in the Start menu under ${NAME}."
!define MUI_ABORTWARNING

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

; Windows' own console host starts Node.js without any window. It lies in the real System32 folder, which a 32-bit
; program like this installer reaches only with the redirection switched off.
!macro Hidden COMMAND
  ${DisableX64FSRedirection}
  Exec '"$WINDIR\System32\conhost.exe" --headless "$INSTDIR\node.exe" ${QUIET} "$INSTDIR\helper.mjs" ${COMMAND}'
  ${EnableX64FSRedirection}
!macroend

; The folder can be named with /D=. A folder that holds files already and is not the helper's own is refused: the
; installer would write its files over files of the same names there, and the uninstaller would delete them.
; helper.mjs is how the helper's own folder is known, also after an installation or a removal that broke off: it is the
; first file that is written, and it goes only when node.exe is gone.
Function .onInit
  IfFileExists "$INSTDIR\helper.mjs" own
  ${DirState} "$INSTDIR" $0
  IntCmp $0 1 0 own own
    MessageBox MB_OK|MB_ICONSTOP "This folder holds other files already:$\r$\n$\r$\n$INSTDIR$\r$\n$\r$\n${NAME} is not installed there. Move those files to another place, or name an empty folder for the helper." /SD IDOK
    SetErrorLevel 2
    Quit
  own:
FunctionEnd

Section "Install"
  ; An older version that is running now is ended first, so that its files can be replaced.
  IfFileExists "$INSTDIR\helper.mjs" 0 fresh
    nsExec::Exec '"$INSTDIR\node.exe" ${QUIET} "$INSTDIR\helper.mjs" stop'
    Pop $0
  fresh:

  SetOutPath "$INSTDIR"
  File "${PROGRAM}\helper.mjs"
  File "${PROGRAM}\node.exe"
  File "${PROGRAM}\helper.ico"
  File "${PROGRAM}\LICENSE.txt"
  File "${PROGRAM}\LICENSE-Node.js.txt"
  File "${PROGRAM}\NOTICES.txt"

  ; For trying it out: another folder for the helper's notes than the usual one.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/DATA=" $R1
  IfErrors usual
    FileOpen $R2 "$INSTDIR\data-folder.txt" w
    ; With its mark in front, so that the helper reads every letter of the name as it was typed.
    FileWriteUTF16LE /BOM $R2 "$R1"
    FileClose $R2
  usual:

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\${NAME}.lnk" "$WINDIR\System32\conhost.exe" '--headless "$INSTDIR\node.exe" ${QUIET} "$INSTDIR\helper.mjs" open' "$INSTDIR\helper.ico" 0 SW_SHOWMINIMIZED "" "Set up ${NAME} and see what it last kept"

  WriteRegStr HKCU "${UNINSTALL}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINSTALL}" "Publisher" "Archive Suite (open source)"
  WriteRegStr HKCU "${UNINSTALL}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL}" "DisplayIcon" "$INSTDIR\helper.ico"
  WriteRegStr HKCU "${UNINSTALL}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${UNINSTALL}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINSTALL}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKCU "${UNINSTALL}" "EstimatedSize" "$0"

  ; A computer that was connected before gets its background task again, with the present paths.
  nsExec::Exec '"$INSTDIR\node.exe" ${QUIET} "$INSTDIR\helper.mjs" installed'
  Pop $0
SectionEnd

Function .onInstSuccess
  IfSilent done
    !insertmacro Hidden "open"
  done:
FunctionEnd

Section "Uninstall"
  ; The helper takes away what it made itself: the task, the notice entry, the kept secrets and its notes.
  nsExec::Exec '"$INSTDIR\node.exe" ${QUIET} "$INSTDIR\helper.mjs" remove'
  Pop $0

  Delete "$SMPROGRAMS\${NAME}.lnk"
  Delete "$INSTDIR\node.exe"
  IfFileExists "$INSTDIR\node.exe" stays
    Delete "$INSTDIR\helper.mjs"
    ; It says where the notes are, for as long as a helper is there that could be started.
    Delete "$INSTDIR\data-folder.txt"
  stays:
  Delete "$INSTDIR\helper.ico"
  ; The files of the helper by their names: the folder can be one of the person's own, with other files in it.
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\LICENSE-Node.js.txt"
  Delete "$INSTDIR\NOTICES.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${UNINSTALL}"

  ; The uninstaller works from a copy of itself in the temporary folder, and a running program can't delete its own
  ; file. A command that waits a few seconds takes that copy away, and its folder if nothing else is in it. The
  ; command starts in another folder, so that it doesn't hold the one it removes.
  SetOutPath "$TEMP"
  ${DisableX64FSRedirection}
  Exec '"$WINDIR\System32\conhost.exe" --headless "$WINDIR\System32\cmd.exe" /d /c ping -n 4 127.0.0.1 >nul & del /q "$EXEPATH" & rd "$EXEDIR"'
  ${EnableX64FSRedirection}
SectionEnd
