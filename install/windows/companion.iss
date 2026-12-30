; Chattering Companion for Windows: zero-terminal per-person Setup (design/135).
; Built by scripts/build-companion.js with Inno Setup 6, which passes:
;   /DVersion=0.1.0 /DArch=x64|arm64 /DPayload=<staged bundle>
;   /DStage=<folder with Chattering Companion.exe and bin\>
;   /DIcon=<chattering.ico> /DOutDir=<dist> /DOutName=Chattering-Companion-win-x64
;
; Installs strictly per-user (%LOCALAPPDATA%\Programs\Chattering Companion) with
; ZERO administrator rights, registers the `chattering-companion://` URL protocol
; in HKCU, creates a windowless Start Menu shortcut (no black terminal popup),
; and leaves user credentials untouched on uninstall.

#ifndef Version
  #error Pass /DVersion
#endif

[Setup]
AppId={{9A4E2F18-7C3B-4D6A-B8E1-5F2C9D0E3A74}
AppName=Chattering Companion
AppVersion={#Version}
AppVerName=Chattering Companion {#Version}
AppPublisher=Rockfrog
AppPublisherURL=https://rockfrog.ai
AppSupportURL=https://github.com/MaximeRivest/chattering
DefaultDirName={localappdata}\Programs\Chattering Companion
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableWelcomePage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
UsedUserAreasWarning=no
#if Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
MinVersion=10.0.17763
OutputDir={#OutDir}
OutputBaseFilename={#OutName}
SetupIconFile={#Icon}
UninstallDisplayIcon={app}\chattering.ico
UninstallDisplayName=Chattering Companion
WizardStyle=modern
; Deduplicate node.exe and windowed Chattering Companion.exe into one LZMA2 stream.
Compression=lzma2/max
LZMADictionarySize=262144
SolidCompression=yes
LZMAUseSeparateProcess=yes
CloseApplications=no
VersionInfoVersion={#Version}
VersionInfoProductName=Chattering Companion
VersionInfoCompany=Rockfrog
VersionInfoDescription=Chattering Companion Setup

[Tasks]
Name: desktopicon; Description: "Put Chattering Companion on the desktop"; Flags: unchecked
Name: autostart; Description: "Start Chattering Companion quietly when I sign in to Windows"; Flags: unchecked

[Files]
Source: "{#Payload}\*"; DestDir: "{app}\versions\{#Version}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#Stage}\Chattering Companion.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\bin\*"; DestDir: "{app}\bin"; Flags: ignoreversion
Source: "{#Icon}"; DestDir: "{app}"; DestName: "chattering.ico"; Flags: ignoreversion

[Icons]
Name: "{userprograms}\Chattering Companion"; Filename: "{app}\Chattering Companion.exe"; Parameters: """{app}\bin\companion-open.js"""; WorkingDir: "{%USERPROFILE}"; IconFilename: "{app}\chattering.ico"; Comment: "Connect this PC to Chattering (local folders & meeting capture)"
Name: "{userdesktop}\Chattering Companion"; Filename: "{app}\Chattering Companion.exe"; Parameters: """{app}\bin\companion-open.js"""; WorkingDir: "{%USERPROFILE}"; IconFilename: "{app}\chattering.ico"; Tasks: desktopicon
Name: "{userstartup}\Chattering Companion"; Filename: "{app}\Chattering Companion.exe"; Parameters: """{app}\bin\companion-open.js"" --no-browser"; WorkingDir: "{%USERPROFILE}"; IconFilename: "{app}\chattering.ico"; Tasks: autostart

[Registry]
; Register `chattering-companion://` custom URL scheme per-user (zero admin rights).
Root: HKCU; Subkey: "Software\Classes\chattering-companion"; ValueType: string; ValueName: ""; ValueData: "URL:Chattering Companion Protocol"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\chattering-companion"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\chattering-companion\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\chattering.ico,0"
Root: HKCU; Subkey: "Software\Classes\chattering-companion\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Chattering Companion.exe"" ""{app}\bin\companion-open.js"" ""%1"""

[Run]
Filename: "{app}\Chattering Companion.exe"; Parameters: """{app}\bin\companion-open.js"""; Description: "Open Chattering Companion"; Flags: postinstall nowait skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\versions"
Type: files; Name: "{app}\current.txt"
Type: files; Name: "{app}\previous.txt"
Type: dirifempty; Name: "{app}\bin"
Type: dirifempty; Name: "{app}"

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var Old: AnsiString;
begin
  if CurStep = ssPostInstall then begin
    if LoadStringFromFile(ExpandConstant('{app}\current.txt'), Old) and (Trim(Old) <> '{#Version}') then
      SaveStringFromFile(ExpandConstant('{app}\previous.txt'), Trim(Old) + #13#10, False);
    SaveStringFromFile(ExpandConstant('{app}\current.txt'), '{#Version}', False);
  end;
end;
