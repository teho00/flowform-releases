# FlowForm 기능 지도

프로그램의 기능을 사용 흐름대로 나눈 지도입니다. 무엇이 있고 어디까지 됐는지, 어떤 제약이 있는지를 봅니다. 할 일의 순서는 개발 인계서의 작업 대기열, 바뀐 시기는 [CHANGELOG.md](CHANGELOG.md), 사용법은 [사용자 매뉴얼](docs/USER_GUIDE.md), 검증 수치는 [검증 기록](docs/VALIDATION.md)에 있습니다. 관리 규칙은 개발 저장소의 AGENTS.md "작업 대기열"의 "기능 지도"에 있습니다.

상태: ✅ 사용 가능 · 🟡 제약 있음 · ⏳ 대기열에 있음(번호는 HANDOFF 대기열) · ✖ 하지 않기로 함 · 💡 아이디어(대기열 밖)

## 한눈에 보기

```
FlowForm
├─ 1 CAD
│  ├─ 1.1 2D 스케치 ✅  영역 다중 선택·병합·복원 ✅  유로 오프셋·턴 반지름 편집 ✅
│  ├─ 1.2 3D 모델링 ✅  돌출·절삭·필렛·면 끌기·부품 이동
│  ├─ 1.3 STEP 가져오기·내보내기 ✅ (크기 제한 없음) · 작업 파일(.flowform) 열기·저장·덮어쓰기 ✅
│  ├─ 1.4 유체 체적 ✅  절삭 → 유체 / 내부 공간 추출 / 스케치 돌출 − 부품 차집합 ✅
│  └─ 1.5 PEMFC 사행 유로 생성기 ✅  직각·곡률 턴, 병렬 채널, 자동 입·출구 · CNL·직각·곡률 압력강하 비교(가습 O₂·H₂) ✅
│     └─ 평행(U·Z형) ✅ · 다른 유로 종류 💡 깍지형(GDL 필요) · 핀·격자형 · 물결·방해판·점축소 채널 · 나선형 · 잎맥·프랙탈형
├─ 2 해석 준비
│  ├─ 2.1 입·출구·GDL·외벽/바닥 경계 역할(Wall/Slip/Freestream/Moving Ground) 지정 ✅  단면 보기·내부 면 선택 ✅  단면 위치 mm 입력(CAD·체적·메쉬·컨투어) ✅  (형상 바뀌면 자동 재지정)
│  ├─ 2.2 유체 물성 ✅  (기체 7종·가습 H₂/O₂ Wilke 혼합·물, 온도·압력·가습기 이슬점 반영)
│  ├─ 2.3 경계 조건 ✅  Re 표시·영역 경고 · 면적/체적/유량 자동 단위·km/h·ccm(건조 기준 환산) · 마하수(Ma)·압축성 경고(Ma ≥ 0.3) ✅
│  ├─ 2.4 유동 모델  층류 ✅ · k-ω SST 🟡(경계층 해상 부족) · 천이 모델 ✖
│  ├─ 2.5 GDL 다공층 🟡  층류·CPU(병렬 ✅)·축 정렬 면만 · 촉매 면 분리 ✅ · 촉매 면 지도 ⏳31-c(보류) · 채널 배수 ⏳31-d · 외부 연동 ⏳31-e
│  └─ 2.6 메쉬
│     ├─ Hex Dominant ✅ (표준)  표면 세분화(0~3단계·곡면/내부 물체/전체) · 미끄럼 외벽 · 후류 세분화 박스 ✅
│     ├─ Hex Sweep · 사면체 HXT ✅ (검산용)
│     ├─ 메쉬 보기·단면·품질 지도 ✅ (비직교각 구간·이웃 셀 크기 비) · 생성 진행률 바 ✅
│     └─ 셀 수 상한 ✅  Hex Dominant 350만 · 그 밖 50만
├─ 3 계산
│  ├─ 3.1 정상 해석 ✅  piso-simplec-v2, 압력차 수렴 판정, 반복 단계 진행률 표시
│  ├─ 3.2 비정상 해석 ✅  자동 Δt, 유량 변경 예약·실행 중 변경, 물리 시간 진행률, 지금 끝내기·중지
│  ├─ 3.3 CPU 병렬(MPI) ✅  PC별 코어 수 보정 ✅
│  ├─ 3.4 GPU 압력 🟡 (CPU보다 느려 기본값 아님) · AmgX ✖
│  └─ 3.5 실행 예상(Run Estimate) ✅  이 PC 기록으로 학습 · 탭 이동 ETA 유지 · 상단 작업 중 램프 ✅
├─ 4 결과
│  ├─ 4.1 공통  압력차·속력·Cd/Cl(후반 50% 기본·시작 시각 연동·막힘 비율·y⁺·실행 전 막힘 예상) ✅ · 컨투어 9종 ✅ · 색 범위 직접 입력 ✅ · 컨투어 입구·출구·GDL 면 표시 각각 켜고 끄기 ✅ · 단면 속도 벡터 화살표·배경 투명도 ✅ · CSV·케이스 다운로드 ✅ · 논문용 내보내기(3D 프리셋·2D Origin 양식·Origin CSV) ✅
│  ├─ 4.2 정상  메쉬 독립성 GCI ✅(CNL 판 경계층 0층·3층 검증 ✅ · 정사각 덕트 손계산 대조 ✅) · 설계 비교 표·유량 묶음 실행·ΔP–Q 곡선 ✅ · 높이별 속력 프로파일 ✅ · 유로 경로 압력 분포 ✅
│  └─ 4.3 비정상
│     ├─ 시간 응답 그래프(유량·ΔP) 🟡 저장 장면 수만큼의 점
│     ├─ 컨투어 재생 ✅  끊김 해결 ✅
│     ├─ 매 스텝 시간 이력·관찰 점·주파수 ✅  body 패치 항력·양력 시간 이력 ✅
│     ├─ 장면별 와도·Q ✅
│     ├─ 저장 시작 시각·저장 용량 축소 ✅
│     ├─ 유량 변경 응답 비교 ✅
│     └─ 재생 길이·영상 내보내기 ✅
├─ 5 실행 기록 ✅  대기열·예상 시간·컨투어 비교·검색·메모·보관·삭제·복원·용량 정리
│  └─ 네 가지 기록 보기·Ctrl+휠·화면 캡처 썸네일·케이스 ZIP 다운로드 ✅
├─ 6 앱·배포
│  ├─ 6.1 Windows 창(WebView2) ✅  실패 시 브라우저 전환·DPI 항목 처리
│  ├─ 6.2 온라인 통합 설치판 ✅  WSL·Ubuntu·OpenFOAM·GPU 자동 준비
│  ├─ 6.3 서명된 업데이트 ✅
│  └─ 6.4 오프라인 통합 설치판 🟡 연구실 내부용, 별도 PC 검증 ⏳(보류 C1)
└─ 7 검증·도구
   ├─ 7.1 평행 평판 벤치마크 ✅
   ├─ 7.2 자동 시험 ✅ (화면 자동 시험 없음)
   └─ 7.3 tools/bench 솔버·병렬·GPU 비교 ✅
```

## 1 CAD

| 기능 | 상태 | 제약·메모 | 코드 · 문서 |
|---|---|---|---|
| 2D 스케치(선·사각형·원·타원·호, 트림·분할, 스냅, 치수 입력) | ✅ | | `channel_ui/cad*.js`, `cad_sketch*.py` · [3D CAD 실행](docs/USER_GUIDE.md) |
| 닫힌 영역 Ctrl 다중 선택, 병합(I), 원본 복원(Shift+I) | ✅ | 같은 평면의 영역을 하나의 윤곽으로 병합. 원본 스케치와 치수 보존 | cad_sketch.py, channel_ui/cad.js |
| 유로 오프셋(중심선 → 양쪽 벽), 폭·턴 반지름 편집 | ✅ | 교차·분기 없는 중심선 | [정밀 스케치와 유로 윤곽](docs/USER_GUIDE.md) |
| 돌출·절삭·필렛·면 끌기·부품 이동, 실행 취소 | ✅ | | `cad_model.py` |
| 모서리 투영, 면 숨기기 | ✅ | | |
| 3D 면 다중 선택 (Ctrl/Shift/⌘ + 클릭) | ✅ | 개수·합계 면적 표시, 여러 면 한 번에 숨기기(H). 필렛·면 끌기의 다중 적용은 서버 연산 확장이 필요해 보류 | `channel_ui/cad.js` `onPick`, `cad-view.js` |
| STEP 가져오기·내보내기 | ✅ | 닫힌 솔리드, 크기 제한 없음(디스크 여유 공간이 한도). 원래 위치에서 열고 처음 읽은 STEP을 `cad-projects/step/`에 보관, 원본 STEP 덮어쓰기(.bak) | `cad_model.py` `save_step`, `cad_files.py` |
| CAD 작업 파일(.flowform) 열기·저장·다른 이름으로 저장, 저장 안 한 변경 표시, 외부 변경 충돌 확인 | ✅ | Windows 파일 선택 창(서버가 경로를 토큰으로만 보관). 브라우저 단독은 업로드·다운로드 | `cad_files.py`, `channel_ui/cad.js` |
| 유체 체적: 절삭으로 만들기, 내부 공간 추출(개구부 선택), 스케치 돌출 차집합(부품 제외) | ✅ | 하나의 연결된 체적. 여러 공간으로 나뉘면 연결 성분 하나를 명시적으로 선택 (`domainSubtract`) | `cad_model.py`, `channel_ui/cad.js`, `test_cad.py`, `test_imported_cavity.py` |
| PEMFC 사행 유로 생성기 | ✅ | 기본 10 × 10 mm 단일 사행 5줄. 직각·곡률, 병렬 헤더(CNL 판 그림 배치: 필요한 길이의 헤더, 2026-12-04), 치수 재편집과 자동 입·출구 | `cad_serpentine.py`, [사행 유로](docs/USER_GUIDE.md#cad) |
| 평행 유로(Parallel, U·Z형 매니폴드) 생성 | ✅ | 매니폴드 폭과 직선 채널 수, 입·출구 자동 지정, 해석 후 단면 유량 및 CV 비교 | `cad_serpentine.py` |
| 💡 깍지형 유로(Interdigitated) | 💡 | 2026-12-02 사용자 논의. 입·출구 채널이 막혀 가스가 리브 밑 GDL로 강제 통과 → GDL 다공층과 함께 풀어야 의미. 지금 GDL은 축 정렬 판 하나만 | `cfd_case.write_gdl` |
| 💡 핀·격자형(Pin/Grid), 나선형(Spiral) 유로 | 💡 | 2026-12-02 사용자 논의. 핀형은 정체 구역·물 고임 비교용 | |
| 💡 채널 변형: 물결(Wave), 방해판(Baffle), 점축소(Tapered) | 💡 | 2026-12-02 사용자 논의. 채널 안 형상으로 GDL 유입을 늘리는 대신 압력강하 증가 — 맞교환 비교 | |
| 💡 잎맥·프랙탈형(Bio-inspired), 3D 미세 메쉬·금속 폼 | 💡 | 2026-12-02 사용자 논의. 금속 폼은 다공층 모델로 | |
| 💡 여러 곡선 동시 이동, 눈금 숫자가 솔리드와 겹침 | 💡 | 2026-11-28 보류 목록 | HANDOFF "사용자가 정한 것" |

## 2 해석 준비

| 기능 | 상태 | 제약·메모 | 코드 · 문서 |
|---|---|---|---|
| 입·출구·미끄럼 외벽 지정, 단면(Section) 보기·내부 면 선택, 치수 변경 후 자동 재지정, 프로젝트별 조건 기억 | ✅ | 미끄럼 외벽(`slip`)은 3D 클릭 토글·외곽 외벽 자동 선택 지원, 경계층·세분화 제외 | `channel_ui/flow.js`, `channel_ui/cad-view.js` |
| 외부 유동 경계: 자유류(freestream) 옆·위 경계, 움직이는 바닥(moving ground) | ✅ | 2026-12-02 대기열 19 완료(`cc607b0`). 면 역할 선택(Wall/Slip/Freestream/Moving Ground)과 Ground Speed 입력, 자유류 막힘 완화 안내 구현. 실제 OpenFOAM v14 3건 검증(`010d78b65c1b`, `3e21744d2e9a`, `b29b823dbc11`). 바퀴 회전은 별도 | |
| 유체 물성(공기·물·H₂·O₂·N₂·He·CO₂·직접 입력) | ✅ | 등온 비압축. 기체 −50~500 °C, 물 0~100 °C | `channel_ui/fluid-properties.js` |
| 입구 속도(`m/s·km/h`)·유량, 출구 게이지 압력, 수력직경 Re, 면적·체적·유량 자동 단위 변환 | ✅ | Re 계산은 서버·화면 같은 규칙 | `flow_setup.py`, `channel_ui/cad-view.js` |
| 마하수(Ma) 표시 및 압축성 경고(Ma ≥ 0.3) | ✅ | 기체별 γ·몰질량·온도로 음속 계산, Setup·결과·설계 비교에 표시하고 Ma ≥ 0.3 경고 | `flow_setup.py`, `channel_ui/fluid-properties.js`, `flow.js`, `flow-compare.js` |
| 층류 | ✅ | Re < 2,000 기본 | |
| k-ω SST | 🟡 | 경계층 메쉬가 얇아 대부분 벽함수(y⁺ 30~300). 결과 보고 때 y⁺ 함께 적기 | [유동 모델 검증](docs/VALIDATION.md) |
| 천이 영역(Re 2,000~4,000) | ✖ | 믿을 모델이 없어 층류로 계산하고 경고. kOmegaSSTLM·LES 쓰지 않음 | HANDOFF "사용자가 정한 것" |
| GDL 다공층(Darcy, 이방성 투과도) | 🟡 | 층류·CPU(2만 셀 이상 병렬), 축 정렬 접촉 면만. GDL 유무가 섞인 비교 금지 | `cfd_case.write_gdl`, `app.add_gdl` · [GDL 다공층 검증](docs/VALIDATION.md) |
| GDL 촉매 면과 측면 분리 | ✅ | 기존 기록과 호환. 랜드 아래 교차 유량 지표는 정의 대기 | `cfd_case.py` |
| 평균 포화도 기반 투과율 보정 | ✖ | 습윤 물성 근거 부족으로 폐기 | 개발 문서 PEMFC_REFERENCES.md |
| 촉매 면 국소 조건 지도 | ⏳31-c | 실험 자료와 낮은 당량비 조건을 기다리는 중 | 개발 문서 docs/research/README.md |
| 단일 채널 액적 배수와 외부 완전 연성 내보내기 | ⏳31-d·31-e | 선행 작업 대기 | 개발 문서 docs/research/README.md |
| 💡 openFuelCell2 탭, O₂·수증기 스칼라 수송, 이상유동(VoF) | 💡 | 사용자 보류(연구실 연계) | HANDOFF "사용자가 정한 것" |
| Hex Dominant(snappyHexMesh), 경계층 0~10층, 내부 점 OCC 폴백 | ✅ | 표준 방식. 3D 사면체화 PLC 오류 시 OCC `isInside` 샘플링으로 폴백. 좁은 90° 모서리에서 층 빠짐 가능 | `cfd_mesh.py` · [헥스 도미넌트 검증](docs/VALIDATION.md) |
| 표면 세분화(0~3단계 · 곡면/내부 물체/모든 일반 벽), 미끄럼 외벽(Slip), 부위별 경계층 | ✅ | 내부 물체 벽(`walls_body` + 내부 곡면) 자동 감지. 미끄럼 외벽은 경계층·세분화 제외 | `flow_setup.py`, `cfd_mesh.py`, `cfd_case.py` |
| Hex Sweep, 사면체 HXT | ✅ | 검산용. 사면체는 같은 목표 길이 Hex보다 ΔP 약 35 % 큼 | `cfd_sweep.py`, `cfd_mesh.py` |
| 메쉬 보기(면 숨기기, 단면, `slip`/`body` 패치), 품질 지도, 생성 진행률 바(02 Run) | ✅ | 큰 메쉬는 화면에 일부만. Hex Dominant는 checkMesh와 같은 계산. 비직교각 지도 기준 20/45/65° 선택. 실행 중 카드 하단 파란 진행바 + 추정 % 표시 | `mesh_preview.py`, `mesh_quality.py`, `app.py` |
| 후류·관심 영역 세분화 박스(Wake / Region Box · 1~3단계) | ✅ | 입구→출구 방향과 내부 물체 범위로 자동 타게팅, 3D 와이어프레임 미리보기. OpenFOAM v14 `refinementRegions`(`mode inside; level N;`) 실측 검증 | `cad_model.py`, `cfd_case.py`, `channel_ui/cad-view.js`, `channel_ui/flow.js` |
| 셀 수 상한 | ✅ | Hex Dominant 350만(예상 300만), 사면체·스윕 50만(예상 30만). 서버·화면 같은 값 | `cfd_mesh.py`, `channel_ui/run-estimate.js` |
| 저장 메쉬로 다시 해석 | ✅ | 형상·입출구가 같을 때 | `/api/flow/runs/<id>/solve` |

## 3 계산

| 기능 | 상태 | 제약·메모 | 코드 · 문서 |
|---|---|---|---|
| 정상 해석(SIMPLEC), 매 반복 입·출구 압력 기록, 압력차 흔들림 판정 | ✅ | 설정을 바꾸면 `SOLVER_PROFILE` 새 이름 | `cfd_case.py` |
| 비정상 해석(PISO, 자동 Δt), 컨투어 저장(자동·개수·간격) | ✅ | 저장 최대 200장면 | `flow_setup.py`, `app.py` `live_solve` |
| 유량 변경 예약, 실행 중 유량 변경, 지금 끝내기, 중지 | ✅ | 실행 중 변경은 다음 저장 시각부터 | [비정상 유동의 입구 유량 조작](docs/USER_GUIDE.md) |
| CPU 병렬(MPI) | ✅ | 2만 셀 이상, 물리 코어 수만큼(GDL 포함). GPU는 1프로세스 | `flow_setup.solver_processes` · [CPU 병렬 계산](docs/USER_GUIDE.md) |
| PC별 병렬 보정(WSL 코어 수 상한, 프로세스당 2,500셀 이상, 성능 코어만) | 🟡 | 혼합 코어 CPU·WSL 제한 PC는 실측 전(시험만) | `flow_setup.solver_cores` · [CPU 병렬 계산](docs/USER_GUIDE.md) |
| GPU 압력 모듈(cuDSS) | 🟡 | 지금 설정에서 CPU 1코어보다 느림 → 기본값 CPU | `gpu_pressure/` · [GPU와 병렬 비교](docs/VALIDATION.md) |
| AmgX GPU 반복해법 | ✖ | 24만~160만 셀에서 CPU 6프로세스보다 1.9~9.3배 느림 | `gpu_pressure/amgx/` · [AmgX 실험](docs/VALIDATION.md) |
| 실행 예상(계산·메쉬·후처리 시간, Δt, y⁺, 경고) | ✅ | 이 PC 기록으로 학습 | `channel_ui/run-estimate.js`, `app.py` `solver_speed` |

## 4 결과

| 기능 | 상태 | 제약·메모 | 코드 · 문서 |
|---|---|---|---|
| 압력차·평균/최대 속력·유량 불균형 지표 | ✅ | | `cfd_case.read_results` |
| 외부 유동 내부 물체(`body`) 항력·양력·정면 투영 면적·$C_d / C_l$·막힘 비율·$y^+$ 자동 계산 | ✅ | 비정상 시간 평균±표준편차(다중 시간 폴더 병합), 막힘 > 5 % 경고(보정식 미적용), OpenFOAM v14 `yPlus`(SST 30~300 밖 경고), 2축 수직 힘·축 이름, 열린/접지 물체 앞면 투영 판별. 차체 모델 실측 검증 | `cfd_case.py`, `app.py`, `channel_ui/flow.js` |
| 컨투어: 게이지 압력·전압·속력·속도 X/Y/Z·와도·Q·벽 전단응력, 표면·단면 | ✅ | 벽 전단응력은 최종 시점 표면, 추가 표시 설정·재생 옵션·유량/압력차 접기 | `flow_contours.py`, `channel_ui/contour-view.js` |
| 뷰포트 빠른 PNG 캡처 | ✅ | CAD·유체 체적·메쉬·유동 컨투어, 길이 스케일바 및 컨투어 정보·색 범례 | `channel_ui/cad-view.js` |
| 단면 속도 벡터 화살표(방향·크기·색·밀도)와 배경 컨투어 투명도(0~100 %) | ✅ | X·Y·Z 단면 전용, 벡터 켤 때 배경 자동 40 %(0 % = 벡터만), 재생·WebM 연동 | `flow_contours.section_vectors`, `channel_ui/contour-view.js` |
| 색 범위 직접 입력 | ✅ | 물리량별, 페이지를 새로 열면 자동 | |
| CSV(전체 셀), 케이스 ZIP, 메쉬 파일 다운로드 | ✅ | | |
| 메쉬 판정표(층 면적·좌우·간격 비) ✅, 면별 세분화 ✅, 물체 모서리 보강 ✅, 층 부족 면 자동 보완 | ⏳37 | 자동 보완만 남음 | `HANDOFF.md` 37 명세 |
| 유로 표준 메쉬 프리셋(채널당 10셀)과 결과의 메쉬 영향 표시 | ✅ | 정상 층류·GDL 없음에서 확인. 실측 비교는 자료 대기(35-E) | `flow_setup.channel_mesh_standard`, `flow.js` `channelPreset` · [유로 표준 메쉬](docs/VALIDATION.md#channel-standard) |
| 풍동 메쉬 프리셋(자동차 36-F) | ⏳36 | 메쉬 기준은 통과, 비정상 해석은 중단 | `HANDOFF.md` |
| 메쉬 독립성 GCI(3단계 계산) | ✅ | 정상 해석. 형상마다 확인 필요 | `flow_setup.grid_convergence` |
| 유량 묶음 실행과 ΔP–Q 비교 | ✅ | 저장 메쉬에서 정상 해석 2~12개 조건 순차 실행 | [사용법](docs/USER_GUIDE.md#results) |
| 설계 비교 표·CSV, 메쉬 비교 표, 높이별 속력 프로파일 | ✅ | 모델·메쉬·유체·GDL 혼합 경고, 수렴 미기록 구분, 조건별 ΔP–Q 곡선과 GCI 수렴 건수 표시 | `app.py` `mesh_comparison` |
| 비정상 시간 응답 그래프(유량·ΔP) | 🟡 | 점이 저장 장면 수만큼뿐 | `flow_contours.timeline` |
| 비정상 컨투어 재생 | ✅ | 시점 공통 색 범위, 새 시점 약 10 ms(7.8만 셀) | |
| 매 스텝 시간 이력(ΔP·입구 유량·관찰 점 최대 8개의 p·U), 평균·진폭·주파수·St | ✅ | 2026-11-30 이후 실행만. 실제 진동 주파수 검출은 진동하는 해석으로 아직 확인 전 | `cfd_case.transient_history`·`oscillation`, `channel_ui/time-history.js` · [매 스텝 시간 이력](docs/USER_GUIDE.md) |
| 비정상 평균 구간 자동 선택과 평균 안정성 판정(Cd, 압력차) | ✅ | MSER 시작 시각, 앞·뒤 절반 평균 차이 1 % 기준. 저장된 자동차 5 s 실행으로 확인 | `cfd_case.averaging_start`, `averaging_check` |
| `body` 패치 항력·양력 시간 이력(`drag_n`, `lift_n`) | ✅ | Time History에서 항력·양력 시계열과 평균·진폭·주파수·St 분석. 차체 비정상 실행 실측 검증 | `cfd_case.py`, `app.py`, `channel_ui/time-history.js` |
| 장면별 와도·Q | ✅ | 비정상 해석 저장 장면에서 표시·재생. 이전 실행은 보유 필드에 따라 마지막 시점 표시 | `cfd_case.py`, `app.py`, `channel_ui/contour-view.js` |
| 저장 시작 시각과 장면 압축 | ✅ | 0부터 해석하고 지정 구간만 저장. 영상용 120장, float32 압축, 이전 텍스트 장면 읽기 | `flow_setup.py`, `flow_contours.py`, `channel_ui/flow.js` |
| 여러 실행의 압력차·유량 겹쳐 보기, 정착 시간과 초과 응답 | ✅ | 비교 실행 최대 3개, 0초 또는 첫 유량 변경 시각 맞춤. 매 스텝 자료로 변경별 압력차 응답 계산 | cfd_case.step_responses, channel_ui/time-history.js |
| 재생 길이 기반 재생, 영상(WebM) 내보내기 | ✅ | 기본 5초, 해석 시간 비례 또는 장면 균등, 최대 30 fps. 영상에 색 범례와 해석 시각 표시 | channel_ui/contour-view.js, channel_ui/contour-playback.js, channel_ui/contour-webm.js |
| 💡 시간 평균·RMS 장, 시간 간격 독립성 확인 | 💡 | 2026-11-30 고찰에서 나옴 | |

## 5 실행 기록

| 기능 | 상태 | 제약·메모 |
|---|---|---|
| 대기열 순서·일시정지·복구·선택 취소, 최초 예상·실제 오차 | ✅ | 단일 실행, 재시작 후 수동 재개 |
| 두 결과 컨투어 비교와 PNG | ✅ | 최종 압력·속력, 카메라·범례·단면 동기화 |
| 메모·별표·보관·기간·셀 수·수렴 필터·프로젝트 및 묶음 그룹 | ✅ | 보관은 분류 표시 |
| 카드 요약(형상·조건·결과), 이름 붙이기, 날짜별 묶음 | ✅ | |
| 검색, 종류·상태 필터, 실패·중지 일괄 삭제 | ✅ | |
| 삭제(복원 가능), 영구 삭제, 저장 용량 표시, 기록 정리 | ✅ | 영구 삭제하면 실행 예상 학습에서도 빠짐 |
| 보기 수준(큰·보통 아이콘·자세히·목록), 화면 캡처 썸네일, 케이스 zip 다운로드 위치 | ✅ | 날짜별 격자·정렬 가능한 자세히 표·한 줄 목록, 전체 완료 기록 썸네일 생성·속력 및 메쉬 단면 일괄 갱신, 케이스 ZIP 다운로드 |

## 6 앱·배포

| 기능 | 상태 | 제약·메모 | 코드 · 문서 |
|---|---|---|---|
| Windows 창(WebView2), 실패 시 브라우저 전환, DPI 항목 처리 | ✅ | | `desktop.py` |
| 온라인 통합 설치판(WebView2·WSL·Ubuntu·OpenFOAM·GPU) | ✅ | [버전별 변경](CHANGELOG.md) | `installer/` · installer/README |
| 설치판 메쉬·솔버 상태와 누락 항목 설치 | ✅ | 상태 재검사, OpenFOAM·CUDA 설치 도우미, Gmsh 복구 링크 | `app.py`, `channel_ui/flow.js` |
| 서명된 업데이트 채널 | ✅ | v0.3.3 이하는 설치 파일 직접 실행 | `installer/update_client.py` |
| 오프라인 통합 설치판 | 🟡 | 0.4.4, 연구실 내부용. WSL 없는 PC 검증 대기(보류 C1) | |
| Windows 코드 서명(Authenticode) | 💡 | 인증서 없음 | |

## 7 검증·도구

| 기능 | 상태 | 메모 |
|---|---|---|
| 평행 평판 벤치마크(이론해 비교) | ✅ | `OpenFOAM14_channel/` |
| 자동 시험 | ✅ | 화면 자동 시험은 없음, UI는 실제 화면 확인 |
| `tools/bench/` 솔버·병렬·큰 메쉬·AmgX 벤치 | ✅ | 솔버 설정을 바꾸기 전 필수 |
| `--demo` 모드 | ✅ | 시험 데이터. 실제 결과로 취급하지 않음 |
