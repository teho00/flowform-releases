# FlowForm Windows 설치 파일과 업데이트 채널

설치 파일은 Windows 10 (빌드 19041 이상) 또는 Windows 11 x64에서 사용자 단위로 설치합니다. Python, Open CASCADE, Gmsh와 Windows 앱 구성이 포함됩니다. WebView2가 없는 PC에서는 설치 프로그램이 Microsoft 부트스트래퍼를 실행합니다. CFD용 OpenFOAM v14는 시작 메뉴의 **FlowForm - OpenFOAM setup**에서 Ubuntu 24.04 WSL에 설치합니다. 온라인 통합판은 아래 절차에 따라 WSL과 지원되는 GPU 압력 모듈을 준비합니다. 설치판 데이터는 %LOCALAPPDATA%\FlowFormInstalled에 보관됩니다.

설치판의 CFD 상단 실행 환경 상태를 열면 **새로고침 아이콘**으로 메쉬·솔버를 다시 확인할 수 있습니다. OpenFOAM이나 지원되는 CUDA 압력 가속이 빠져 있으면 같은 창에서 설치 도우미를 실행할 수 있습니다. 내장 Gmsh가 빠졌으면 복구용 설치판을 다시 받으세요. 설치 중 WSL 배포판 설정이 바뀌면 FlowForm을 완전히 닫았다가 다시 열어 적용합니다.

## 빌드

64비트 Python 3.12 가상 환경에 requirements-cfd.txt, requirements-desktop.txt, installer/requirements-packaging.txt를 설치합니다. 공식 CPython 3.12.10 Windows x64 embeddable ZIP, Microsoft 서명 WebView2 부트스트래퍼, Inno Setup ISCC.exe 경로를 준비합니다. installer/build-windows.ps1에 EmbeddedPythonZip, WebView2Bootstrapper, InnoCompiler, RuntimeEnv, 새 BuildDirectory를 넘깁니다. 결과는 빌드 디렉터리의 dist 아래에 생깁니다.

## 공개 통합 설치 파일

`FlowForm-0.15.0-Windows-x64-Setup.exe` 한 파일을 실행합니다. 설치 중 WebView2 또는 WSL2가 필요하면 Microsoft에서 받습니다. 필요한 Windows 구성 요소를 켜고 재시작한 경우 같은 계정으로 로그인하면 자동으로 이어집니다. 가상화가 활성화된 Windows 10(빌드 19041 이상) 또는 Windows 11 x64, 최초 설치 시 인터넷 연결을 사용합니다.

Canonical 공식 서버의 Ubuntu 24.04 이미지를 SHA-256으로 확인하고 별도 WSL2 배포판으로 가져옵니다. OpenFOAM Foundation의 공식 저장소에서 v14를 설치합니다. NVIDIA GPU가 감지되고 사용자가 NVIDIA 약관을 확인해 동의하면, 설치 도우미가 고정된 NVIDIA 패키지를 PyPI에서 받고 SHA-256을 확인해 OpenFOAM 압력 모듈을 설치 PC에서 빌드합니다. 기본 계산 장치는 CPU입니다. GPU 검증이 성공하면 지원 조건에서 GPU 압력 계산을 선택할 수 있습니다.

공개 통합판 빌드는 위 빌드 명령에 `-OnlineIntegrated`를 추가합니다. 설치 오류는 `%LOCALAPPDATA%\FlowFormInstalled\openfoam-integrated.log`에 기록됩니다. 시작 메뉴의 **FlowForm - OpenFOAM setup**으로 다시 시도할 수 있습니다.

## 연구실용 오프라인 통합 설치 파일

`FlowForm-0.4.4-Windows-x64-Offline-Setup.exe` 한 파일로 시작합니다. 지원 환경은 x64 Windows 11 또는 WSL2를 지원하는 Windows 10(빌드 19041 이상)입니다. BIOS/UEFI의 하드웨어 가상화가 켜져 있어야 하며 설치 중 관리자 권한이 필요할 수 있습니다. 설치 파일과 앱, WSL 가상 디스크를 위해 여유 공간 12 GB 이상을 권장합니다.

1. 설치 파일을 실행하면 FlowForm과 WebView2를 준비하고, 필요한 PC에는 포함된 Microsoft WSL MSI를 설치한 뒤 Virtual Machine Platform을 켭니다.
2. Windows가 재시작을 요구하면 작업을 저장하고 재시작합니다. 같은 Windows 계정으로 로그인하면 도우미가 이어서 실행됩니다.
3. 포함된 Ubuntu 24.04 / OpenFOAM Foundation 14 / CUDA 압력 솔버 이미지를 `FlowForm-OpenFOAM14`라는 전용 WSL2 배포판으로 가져옵니다. 기존 Ubuntu와 기본 배포판 설정을 보존합니다.
4. 설치 확인용 직선 유로를 CPU로 계산하고, 지원되는 NVIDIA Windows 드라이버가 있으면 GPU 압력 풀이와 CPU 결과 일치 여부를 확인합니다. GPU 확인에 실패하면 CPU 결과를 열고 CPU를 기본으로 사용합니다. GPU 드라이버를 정비한 뒤 시작 메뉴의 **FlowForm - OpenFOAM setup**으로 다시 확인할 수 있습니다.
5. 컨투어와 CSV가 생성되면 FlowForm에서 예제 결과를 엽니다. 단계 실패 시 같은 시작 메뉴 항목으로 재시도하며, `%LOCALAPPDATA%\FlowFormInstalled\openfoam-integrated.log`에서 원인을 확인할 수 있습니다.

통합판을 빌드할 때는 위 빌드 명령의 `WebView2Bootstrapper`에 Microsoft 서명 **x64 Evergreen Standalone Installer**를 전달하고 `-WslMsi <Microsoft WSL x64 MSI> -OpenFOAMImage <검증된 .tar.gz 또는 .tar.xz>`를 추가합니다. 2 GB를 넘는 단일 EXE를 지원하는 Inno Setup 6.5 이상을 사용합니다. 설치와 예제 계산은 인터넷 연결 없이 실행할 수 있으며, 앱 업데이트 확인에는 인터넷이 필요합니다. 기존 업데이트 공개 키와 주소를 전달하면 나중에 서명된 상위 버전을 받을 수 있습니다. GPU 이미지 포함 패키지는 연구실 내부 검증용입니다.

## 새 버전 게시

버전 형식은 `주.부.패치`입니다. 호환성을 깨는 변경은 주 버전, 주요 기능 추가와 작업공간 개편은 부 버전, 작은 수정은 패치 버전으로 구분합니다. 공개 버전은 중복 사용하지 않습니다.

통합 설치판 버전은 `0.15.0`입니다. GitHub 태그는 `v0.15.0`, 설치 파일은 `FlowForm-0.15.0-Windows-x64-Setup.exe`, 소스 파일은 `FlowForm-0.15.0-Source.zip`입니다. 연구실용 오프라인 통합 설치 파일은 0.4.4에서 다시 빌드하지 않았습니다.

v0.4.3까지는 마지막 화면에서 OpenFOAM 설치 도우미(`setup-openfoam.ps1`)를 선택할 수 있습니다. 통합 설치판은 처음 설치할 때 설치 도우미(`setup-integrated.ps1`)를 자동으로 실행합니다. v0.13.0부터 앱의 **업데이트 확인**으로 받은 설치는 도우미를 건너뛰고 앱만 다시 엽니다. OpenFOAM 준비를 마치지 못한 PC에서는 시작 메뉴의 **FlowForm - OpenFOAM setup**을 실행합니다.

앱 창(WebView2)이 30초 안에 페이지를 불러오지 못하거나 WebView2 시작 오류를 보고하면, `desktop.py`가 기본 브라우저로 엽니다. 원인은 `desktop.log`에, 이 버전의 브라우저 모드는 `browser-mode.json`에 기록됩니다. 새 버전에서는 창을 다시 시도합니다. 브라우저 모드에는 업데이트 버튼이 없으므로, 실행할 때 새 버전이 있을 때만 설치를 묻습니다. 창이 이미 열려 있을 때 다시 실행하면 새 창 대신 기존 창을 앞으로 가져옵니다. 창을 닫은 뒤에도 프로세스가 남아 WebView2 프로필을 잡고 있으면(0x800700AA) 그 프로세스를 끝내고 창을 다시 열며, 이 경우는 브라우저 모드로 기억하지 않습니다(2026-12-02). WebView2 실행 파일(`msedgewebview2.exe`)에 사용자별 "높은 DPI 설정 재정의" 호환성 항목(HKCU `AppCompatFlags\Layers`, 예: HIGHDPIAWARE)이 있으면 모든 WebView2 창이 0x8007139F로 실패합니다(2026-11-29 본가 PC). 창이 실패하면 앱이 이 항목을 찾아 보여 주고, 사용자가 승인하면 그 항목만 지우고 창을 다시 엽니다. Windows 프로그램 호환성 관리자(PCA)가 지운 항목을 다시 붙이므로(2026-12-05 본가 PC), 한 번 승인하면 프로필의 `webview-dpi-fix.json`에 기록하고 이후 실행마다 창을 만들기 전에 항목을 다시 지웁니다(v0.9.1).

설치·제거 프로그램은 시작할 때 설치 폴더의 runtime에서 실행 중인 FlowForm 프로세스(창을 닫아도 남는 8876 서버 포함)를 먼저 끝냅니다(v0.4.1부터). 그 전 버전의 제거 프로그램은 이 처리가 없으므로, 제거가 막히면 PC를 다시 시작하거나 새 설치 파일을 그 위에 실행합니다.

v0.4.0부터 업데이트 서명 키를 새로 만들었습니다. v0.3.3 이하 설치판은 이전 키를 믿으므로 자동 업데이트로 넘어오지 못합니다. 그 PC에서는 v0.4.0 설치 파일을 한 번 직접 실행하면 데이터가 유지된 채 업데이트되고, 이후 버전은 **업데이트 확인**으로 받습니다. 개인 키를 잃으면 같은 일이 반복되므로 저장소 밖 개인 폴더에 두고 따로 백업합니다. 앱 제목 표시줄과 업데이트 정보에는 설치 파일을 빌드할 때 지정한 버전이 표시됩니다.

GitHub Releases 초안에 설치 파일, 대응 소스 파일, 서명한 `release.json`을 함께 올린 뒤 최신 릴리스로 게시합니다. 릴리스 노트는 저장소의 `CHANGELOG.md` "릴리스 전" 항목으로 쓰고, 게시 후 그 항목을 새 버전 제목 아래로 옮깁니다.

1. 채널을 처음 만들 때만 `installer/publish_update.py init-key`로 서명 키를 생성합니다. 이후 릴리스에서도 같은 개인 키로 서명합니다. 개인 키는 배포 서버나 설치판에 넣지 않습니다.
2. `build-windows.ps1`에 `Version`, `ManifestUrl`, `UpdatePublicKey`를 전달합니다. 공개판의 `ManifestUrl`은 `https://github.com/teho00/flowform-releases/releases/latest/download/release.json`입니다.
3. `installer/publish_update.py sign <키 경로> <설치 파일> <버전> <설치 파일 HTTPS 주소> <release.json 경로>`로 업데이트 정보에 서명합니다. 설치 파일 주소에는 버전별 GitHub 태그를 사용합니다. 태그, 설치 파일 이름, 내부 버전이 같은 번호인지 확인한 뒤 게시합니다.
4. 게시한 뒤 개발 저장소에도 릴리스 소스를 빌드한 커밋에 같은 이름의 주석 태그를 붙이고 올립니다: `git tag -a v<버전> <커밋> -m "FlowForm v<버전> 공개 릴리스 소스"`, `git push origin v<버전>`. v0.4.0~v0.8.0은 2026-12-03에 공개 소스와 파일 내용을 대조해 붙였고, v0.3.3 이하는 개발 저장소 기록 이전이라 공개 저장소 태그만 있습니다.
5. 앱의 **업데이트 확인**에서 새 버전을 승인하면 앱이 HTTPS로 내려받고 Ed25519 서명과 설치 파일의 SHA-256을 검증합니다. 진행 중인 해석이 없으면 설치 후 앱을 다시 엽니다.

Windows Authenticode 코드 서명과 릴리스 매니페스트 서명은 별개입니다. 현재 설치 파일은 Windows 코드 서명 인증서 없이 빌드했습니다.

