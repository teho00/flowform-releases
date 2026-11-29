# FlowForm OpenFOAM v14 setup helper.
# Runs WSL install -> (Windows restart) -> Ubuntu 24.04 -> OpenFOAM v14 in one flow.
# When Windows must restart, it registers itself in RunOnce so setup resumes after sign-in.
$ErrorActionPreference = 'Stop'
$distro = 'Ubuntu-24.04'
$wsl = Join-Path $env:WINDIR 'System32\wsl.exe'
$profileDir = Join-Path $env:LOCALAPPDATA 'FlowFormInstalled'
$pending = Join-Path $profileDir 'openfoam-setup-pending.txt'
$runOnce = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$runOnceName = 'FlowFormOpenFOAMSetup'
$maxRestarts = 2

function Get-WslDistributions {
    $ErrorActionPreference = 'Continue'
    $output = & $wsl --list --quiet 2>$null
    $output | ForEach-Object { ($_ -replace '\x00','').Trim() } | Where-Object { $_ }
}

function Test-WslReady {
    $ErrorActionPreference = 'Continue'
    & $wsl --status *> $null
    return $LASTEXITCODE -eq 0
}

function Get-RestartCount {
    if (-not (Test-Path -LiteralPath $pending)) { return 0 }
    $value = 0
    [void][int]::TryParse((Get-Content -LiteralPath $pending -TotalCount 1), [ref]$value)
    return $value
}

function Clear-PendingRestart {
    Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue
    Remove-ItemProperty -Path $runOnce -Name $runOnceName -ErrorAction SilentlyContinue
}

function Request-Restart([string]$reason) {
    $count = (Get-RestartCount) + 1
    if ($count -gt $maxRestarts) {
        Clear-PendingRestart
        throw ("Windows를 다시 시작한 뒤에도 WSL 설치가 끝나지 않았습니다.`n" +
            "1) BIOS/UEFI에서 가상화(Intel VT-x 또는 AMD SVM)가 켜져 있는지 확인하세요.`n" +
            "2) 관리자 PowerShell에서 'wsl --install --no-distribution'을 실행하고 다시 시작하세요.`n" +
            "3) 그다음 시작 메뉴의 'FlowForm - OpenFOAM setup'을 다시 실행하세요.")
    }
    New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
    Set-Content -LiteralPath $pending -Value $count -Encoding ascii
    $command = '"{0}" -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "{1}"' -f `
        (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'), $PSCommandPath
    New-Item -Path $runOnce -Force | Out-Null
    Set-ItemProperty -Path $runOnce -Name $runOnceName -Value $command
    Write-Host ''
    Write-Host $reason -ForegroundColor Yellow
    Write-Host 'Windows를 다시 시작하고 로그인하면 이 설치가 자동으로 이어집니다.' -ForegroundColor Yellow
    $answer = Read-Host '지금 다시 시작할까요? (Y/N)'
    if ($answer -match '^[Yy]') { Restart-Computer -Force }
    exit 0
}

try {
    if (-not (Test-Path -LiteralPath $wsl)) {
        throw 'WSL을 찾을 수 없습니다. Windows 10 2004(빌드 19041) 이상 또는 Windows 11인지 확인하고 Windows 업데이트를 설치한 뒤 다시 실행하세요.'
    }

    if (-not (Test-WslReady)) {
        Write-Host 'WSL을 설치합니다. 관리자 권한 확인 창이 뜨면 [예]를 누르세요. 인터넷 연결이 필요합니다.'
        & $wsl --install --no-distribution
        if (-not (Test-WslReady)) {
            Request-Restart 'WSL 구성 요소를 설치했습니다. Windows를 다시 시작해야 적용됩니다.'
        }
    }

    if ((Get-WslDistributions) -notcontains $distro) {
        Write-Host 'WSL에 Ubuntu 24.04를 설치합니다. 인터넷 연결이 필요하며 몇 분 걸립니다.'
        & $wsl --install --distribution $distro --no-launch
        if ((Get-WslDistributions) -notcontains $distro) {
            # Some PCs need the web download path when the Store package is unavailable.
            & $wsl --install --distribution $distro --no-launch --web-download
        }
        if ((Get-WslDistributions) -notcontains $distro) {
            Request-Restart 'Ubuntu 24.04 설치를 마치려면 Windows를 다시 시작해야 합니다.'
        }
    }

    Write-Host 'Ubuntu 24.04에 OpenFOAM Foundation v14를 설치하거나 확인합니다. 처음에는 10분 이상 걸릴 수 있습니다.'
    $scriptPath = Join-Path $PSScriptRoot 'install-openfoam.sh'
    $linuxPath = & $wsl --distribution $distro --user root --cd / --exec wslpath -a $scriptPath
    if ($LASTEXITCODE -ne 0 -or -not $linuxPath) { throw 'Ubuntu에서 설치 스크립트를 찾지 못했습니다. Ubuntu를 한 번 열어 초기 설정을 마친 뒤 다시 실행하세요.' }
    $output = & $wsl --distribution $distro --user root --cd / --exec /bin/bash $linuxPath.Trim()
    $exit = $LASTEXITCODE
    $output | ForEach-Object { Write-Host $_ }
    if ($exit -ne 0 -or $output -notcontains 'FLOWFORM_OPENFOAM14_READY') {
        throw 'OpenFOAM 설치를 확인하지 못했습니다. 인터넷 연결을 확인하고 이 도우미를 다시 실행하세요. Ubuntu가 처음 실행 설정을 요구하면 Ubuntu를 한 번 열어 마친 뒤 다시 실행하세요.'
    }

    Clear-PendingRestart
    New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $profileDir 'openfoam14-cpu.ready') -Value 'Verified Ubuntu-24.04 OpenFOAM 14' -Encoding ascii
    Write-Host 'OpenFOAM v14 준비가 끝났습니다. FlowForm의 CFD 화면을 다시 여세요.' -ForegroundColor Green
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
} finally {
    Read-Host '창을 닫으려면 Enter를 누르세요' | Out-Null
}
