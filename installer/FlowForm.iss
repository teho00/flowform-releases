#ifndef ReleaseVersion
  #define ReleaseVersion "0.1.0"
#endif

[Setup]
AppId={{3F6A280A-4682-4A2D-A84A-69AA3AE0961B}
AppName=FlowForm
AppVersion={#ReleaseVersion}
AppPublisher=FlowForm
DefaultDirName={localappdata}\Programs\FlowForm
DefaultGroupName=FlowForm
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
#ifdef IntegratedSetup
ArchitecturesAllowed=x64os
#else
ArchitecturesAllowed=x64compatible
#endif
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.19041
OutputDir=..\..\dist
#ifdef OfflineSetup
OutputBaseFilename=FlowForm-{#ReleaseVersion}-Windows-x64-Offline-Setup
#else
OutputBaseFilename=FlowForm-{#ReleaseVersion}-Windows-x64-Setup
#endif
SetupIconFile=..\..\payload\app\channel_ui\flowform.ico
UninstallDisplayIcon={app}\app\channel_ui\flowform.ico
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
VersionInfoVersion={#ReleaseVersion}

[Languages]
Name: "korean"; MessagesFile: "compiler:Languages\Korean.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
korean.DesktopTask=바탕화면에 FlowForm 바로가기 만들기
english.DesktopTask=Create a FlowForm desktop shortcut
korean.LaunchApp=FlowForm 실행
english.LaunchApp=Start FlowForm
korean.SetupSolver=OpenFOAM v14 설치 도우미 실행
english.SetupSolver=Start the OpenFOAM v14 setup helper
korean.WebViewMissing=Microsoft Edge WebView2를 설치하지 못했습니다. 인터넷 연결을 확인하고 다시 시도하세요.
english.WebViewMissing=Microsoft Edge WebView2 could not be installed. Check your Internet connection and retry.
korean.OfflineWebViewMissing=포함된 Microsoft Edge WebView2를 설치하지 못했습니다. Windows를 다시 시작한 뒤 설치 파일을 다시 실행해 주세요.
english.OfflineWebViewMissing=The bundled Microsoft Edge WebView2 could not be installed. Restart Windows and run Setup again.

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopTask}"; Flags: unchecked

[Files]
Source: "..\..\payload\runtime\*"; DestDir: "{app}\runtime"; Excludes: "*.pyc"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\..\payload\app\*"; DestDir: "{app}\app"; Excludes: "*.pyc,offline"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef OfflineSetup
Source: "..\..\payload\app\offline\*"; DestDir: "{app}\app\offline"; Flags: ignoreversion nocompression
#endif
Source: "..\..\payload\MicrosoftEdgeWebview2Setup.exe"; Flags: dontcopy

[Icons]
Name: "{group}\FlowForm"; Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\app\installed_launch.py"""; WorkingDir: "{app}"; IconFilename: "{app}\app\channel_ui\flowform.ico"
#ifdef IntegratedSetup
Name: "{group}\FlowForm - OpenFOAM setup"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File ""{app}\app\setup-integrated.ps1"" -Repair"; WorkingDir: "{app}"; IconFilename: "{app}\app\channel_ui\flowform.ico"
#else
Name: "{group}\FlowForm - OpenFOAM setup"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File ""{app}\app\setup-openfoam.ps1"""; WorkingDir: "{app}"; IconFilename: "{app}\app\channel_ui\flowform.ico"
#endif
Name: "{group}\FlowForm - 설치 안내"; Filename: "{app}\app\설치안내.txt"
Name: "{autodesktop}\FlowForm"; Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\app\installed_launch.py"""; WorkingDir: "{app}"; IconFilename: "{app}\app\channel_ui\flowform.ico"; Tasks: desktopicon

[InstallDelete]
Type: files; Name: "{autodesktop}\FlowForm (설치판).lnk"

[Run]
#ifdef IntegratedSetup
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File ""{app}\app\setup-integrated.ps1"""; WorkingDir: "{app}"; StatusMsg: "OpenFOAM v14 ..."; Flags: nowait; Check: not IsFlowFormUpdate
#else
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File ""{app}\app\setup-openfoam.ps1"""; Description: "{cm:SetupSolver}"; Flags: postinstall skipifsilent nowait; Check: NeedsOpenFOAM
Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\app\installed_launch.py"""; WorkingDir: "{app}"; Description: "{cm:LaunchApp}"; Flags: postinstall skipifsilent nowait
#endif
; 앱에서 받은 업데이트는 OpenFOAM 설치 도우미를 다시 실행하지 않고 앱만 엽니다.
Filename: "{app}\runtime\pythonw.exe"; Parameters: """{app}\app\installed_launch.py"""; WorkingDir: "{app}"; Flags: nowait; Check: IsFlowFormUpdate

[Code]
function IsFlowFormUpdate: Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), '/FLOWFORMUPDATE') = 0 then
    begin
      Result := True;
      exit;
    end;
end;

// 처음 설치하는 PC는 마지막 화면에서 OpenFOAM 설치 도우미가 기본으로 켜져 있습니다.
// 도우미가 확인을 마쳐 준비 표식이 있으면 선택지를 보이지 않습니다(시작 메뉴에서 다시 실행 가능).
function NeedsOpenFOAM: Boolean;
begin
  Result := not FileExists(ExpandConstant('{localappdata}\FlowFormInstalled\openfoam14-cpu.ready'));
end;

function HasRuntime(Hive: Integer): Boolean;
var
  V: String;
begin
  Result := RegQueryStringValue(Hive,
    'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', V)
    and (V <> '') and (V <> '0.0.0.0');
end;

// 창을 닫아도 설치판 서버(포트 8876)가 백그라운드에 남을 수 있습니다.
// 이 프로세스가 설치 폴더의 runtime 파일을 잡고 있으면 덮어쓰기·제거가 실패하므로 먼저 끝냅니다.
procedure StopFlowForm;
var
  ResultCode: Integer;
  Runtime: String;
begin
  Runtime := ExpandConstant('{app}\runtime\');
  StringChangeEx(Runtime, '''', '''''', True);
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoLogo -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | ' +
    'Where-Object { $_.ExecutablePath -like ''' + Runtime + '*'' } | ' +
    'ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 500"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function InitializeUninstall: Boolean;
begin
  StopFlowForm;
  RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\RunOnce', 'FlowFormOpenFOAMSetup');
  RegDeleteValue(HKCU, 'Software\Microsoft\Windows\CurrentVersion\RunOnce', 'FlowFormIntegratedSetup');
  Result := True;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ResultCode: Integer;
begin
  Result := '';
  StopFlowForm;
  if HasRuntime(HKLM32) or HasRuntime(HKCU) then exit;
  ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
  if not Exec(ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe'), '/silent /install',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode)
    or (ResultCode <> 0) then
#ifdef OfflineSetup
    Result := ExpandConstant('{cm:OfflineWebViewMissing}');
#else
    Result := ExpandConstant('{cm:WebViewMissing}');
#endif
end;


