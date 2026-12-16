# FlowForm

Windows에서 유로를 설계하고 OpenFOAM Foundation v14로 압력강하와 유량 분배를 비교하는 로컬 CAD·CFD 앱입니다. STEP 부품의 내부 공간을 추출하거나 사행·평행 유로를 치수로 만들 수 있습니다.

## 설치와 실행

1. [Windows 설치 파일](https://github.com/teho00/flowform-releases/releases/latest)에서 x64 설치 프로그램을 받습니다. Windows 10 빌드 19041 이상 또는 Windows 11, 가상화 활성화와 최초 설치 시 인터넷 연결이 필요합니다.
2. 설치 도우미로 WSL2, Ubuntu, OpenFOAM을 준비합니다. 재시작을 요청받으면 같은 계정으로 로그인합니다.
3. FlowForm을 열고 **OpenFOAM CFD** 상단의 실행 환경에서 메쉬와 솔버 준비 상태를 확인합니다. 필요한 구성 요소는 설치 도우미로 보완한 뒤 새로고침합니다.

## 첫 유로 해석

1. **3D CAD**에서 **Serpentine Channel (사행 유로)**을 기본 치수로 생성합니다. 생성한 유체 체적과 입·출구를 확인하고 **유동해석 설정**을 누릅니다.
2. **Setup (형상·조건)**에서 유체, 입구 유량과 단위, 출구 압력, 유동 모델을 확인합니다. **Hex Dominant**로 메쉬를 생성합니다.
3. **Mesh (메쉬)**에서 형상과 품질을 확인하고 **이 메쉬로 해석 실행**을 누릅니다. **Run (실행)**에서 잔차 추이와 종료 사유를 봅니다.
4. **Results (결과)**에서 압력차와 단면 컨투어를 확인합니다. **History (실행 기록)**에서 동일한 운전 조건의 해석을 선택해 비교합니다.

형상 비교 전에는 메쉬 수렴 지수(GCI), 솔버 수렴 여부, 유체·유량 기준과 기체 확산층(GDL) 조건을 함께 확인하세요. 현재 기본 해석은 등온·비압축 단상 유동입니다.

## 소스에서 실행

Python 3.12가 설치된 Windows에서 저장소 최상위 폴더를 PowerShell로 열고 실행합니다. 실제 해석에는 WSL의 OpenFOAM v14가 필요합니다.

```powershell
python -m venv .cad-venv
.\.cad-venv\Scripts\python.exe -m pip install -r requirements-cfd.txt -r requirements-desktop.txt
.\.cad-venv\Scripts\python.exe desktop.py --port 8766 --runs-dir .\runs
```

## 문서

| 찾는 내용 | 문서 |
|---|---|
| CAD 조작, CFD 설정, 결과 해석과 내보내기 | [사용자 매뉴얼](docs/USER_GUIDE.md) |
| 실제 계산 조건, 실행 ID, 메쉬 오차와 성능 비교 | [검증 기록](docs/VALIDATION.md) |
| 버전별 기능과 개발판 변경 | [변경 이력](CHANGELOG.md) |
| Windows 설치·복구와 빌드 | [설치 안내](installer/README.md) |
| 평행 평판 검산 예제 | [OpenFOAM14_channel](OpenFOAM14_channel/README.md) |
