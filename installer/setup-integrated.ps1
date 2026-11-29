param([switch]$Repair)

$ErrorActionPreference = 'Stop'
$distro = 'FlowForm-OpenFOAM14'
$profileDir = Join-Path $env:LOCALAPPDATA 'FlowFormInstalled'
$payload = Join-Path $PSScriptRoot 'offline'
$runtime = Join-Path (Split-Path -Parent $PSScriptRoot) 'runtime'
$wsl = Join-Path $env:WINDIR 'System32\wsl.exe'
$state = Join-Path $profileDir 'openfoam-integrated.json'
$pending = Join-Path $profileDir 'openfoam-integrated-restart.txt'
$log = Join-Path $profileDir 'openfoam-integrated.log'
$runOnce = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
$runOnceName = 'FlowFormIntegratedSetup'
$online = Test-Path -LiteralPath (Join-Path $PSScriptRoot 'install-gpu-online.sh')

function Get-BootId {
    (Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o')
}

function Request-Restart {
    $command = 'powershell.exe -NoLogo -NoProfile -ExecutionPolicy RemoteSigned -File "{0}"' -f $PSCommandPath
    if ($command.Length -gt 260) { throw '설치 경로가 너무 깁니다. 기본 설치 경로를 사용해 주세요.' }
    Set-Content -LiteralPath $pending -Value (Get-BootId) -Encoding ascii
    New-Item -Path $runOnce -Force | Out-Null
    Set-ItemProperty -Path $runOnce -Name $runOnceName -Value $command
    Write-Host 'Windows를 다시 시작하고 같은 계정에 로그인하면 설치가 이어집니다.' -ForegroundColor Yellow
    if ((Read-Host '열려 있는 작업을 저장한 뒤 지금 다시 시작할까요? (Y/N)') -match '^[Yy]$') {
        & (Join-Path $env:WINDIR 'System32\shutdown.exe') /r /t 0
        if ($LASTEXITCODE) { throw 'Windows를 시작 메뉴에서 다시 시작해 주세요.' }
    }
}

function Invoke-Administrator([string]$program, [string]$arguments) {
    Write-Host 'Windows 구성 요소를 설정합니다. 관리자 권한 요청이 뜨면 [예]를 눌러 주세요.'
    $process = Start-Process -FilePath (Join-Path $env:WINDIR "System32\$program") `
        -Verb RunAs -ArgumentList $arguments -Wait -PassThru
    if ($process.ExitCode -notin 0,3010) { throw "$program 설치 실패 (코드 $($process.ExitCode))." }
    return ($process.ExitCode -eq 3010)
}

function Test-ModernWsl {
    if (!(Test-Path -LiteralPath $wsl)) { return $false }
    $ErrorActionPreference = 'Continue'
    $output = (& $wsl --version 2>$null | Out-String) -replace '\x00',''
    return ($LASTEXITCODE -eq 0 -and $output -match '(?m)^\s*WSL[^:\r\n]*:\s*\d+\.\d+')
}

function Get-Distributions {
    $ErrorActionPreference = 'Continue'
    & $wsl --list --quiet 2>$null | ForEach-Object { ($_ -replace '\x00','').Trim() }
}

function Save-UbuntuImage([string]$target) {
    $base = 'https://releases.ubuntu.com/noble'
    $curl = Join-Path $env:WINDIR 'System32\curl.exe'
    $sums = & $curl -fsSL --proto '=https' --proto-redir '=https' --retry 2 "$base/SHA256SUMS"
    if ($LASTEXITCODE) { throw '공식 Ubuntu 서버의 검사값을 받지 못했습니다. 인터넷 연결을 확인해 주세요.' }
    $images = foreach ($entry in $sums) {
        if ($entry -match '^([a-f0-9]{64})\s+\*?(ubuntu-(24\.04(?:\.\d+)?)-wsl-amd64\.wsl)$') {
            @{hash=$Matches[1]; name=$Matches[2]; version=[version]$Matches[3]}
        }
    }
    $image = $images | Sort-Object { $_.version } -Descending | Select-Object -First 1
    if (!$image) { throw '공식 Ubuntu 24.04 x64 WSL 이미지를 찾지 못했습니다.' }
    & $curl -fL --proto '=https' --proto-redir '=https' --retry 2 -o $target "$base/$($image.name)"
    if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $target).Hash -ne $image.hash) {
        throw 'Ubuntu 이미지를 내려받거나 검사하는 데 실패했습니다.'
    }
}

function Invoke-LinuxSetup([string]$file, [string]$expected) {
    $linuxPath = & $wsl --distribution $distro --user root --cd / --exec wslpath -a (Join-Path $PSScriptRoot $file)
    if ($LASTEXITCODE -ne 0 -or !$linuxPath) { return $false }
    $ok = $false
    & $wsl --distribution $distro --user root --cd / --exec bash $linuxPath.Trim() | ForEach-Object {
        Write-Host $_
        if ($_ -eq $expected) { $ok = $true }
    }
    return ($LASTEXITCODE -eq 0 -and $ok)
}

$lock = [System.Threading.Mutex]::new($false, 'Local\FlowFormIntegratedSetup')
$ownsLock = $false
try {
    try { $ownsLock = $lock.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $ownsLock = $true }
    if (!$ownsLock) { return }
    New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
    Start-Transcript -LiteralPath $log -Append | Out-Null
    Write-Host 'FlowForm 통합 설치 · OpenFOAM v14'
    if (Test-Path -LiteralPath $pending) {
        if ((Get-Content -LiteralPath $pending -Raw).Trim() -eq (Get-BootId)) {
            Request-Restart
            return
        }
        Remove-Item -LiteralPath $pending
    }

    $restart = $false
    if (!(Test-ModernWsl)) {
        $msi = Join-Path $payload 'wsl-x64.msi'
        try {
            if ($online) {
                Write-Host 'Microsoft 공식 배포처에서 WSL2를 받습니다.'
                $msi = Join-Path $profileDir 'wsl-setup-x64.msi'
                $curl = Join-Path $env:WINDIR 'System32\curl.exe'
                $url = 'https://github.com/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.x64.msi'
                & $curl -fL --proto '=https' --proto-redir '=https' --retry 2 -o $msi $url
                if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $msi).Hash -ne '2313EFC5873E3F8552F42E77F950FABD913C0289078FA89D2100F3421A525EAA') {
                    throw 'Microsoft WSL 설치 파일을 내려받거나 검사하는 데 실패했습니다.'
                }
            }
            $signature = Get-AuthenticodeSignature -LiteralPath $msi
            if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation') {
                throw 'Microsoft WSL 설치 파일의 서명을 확인하지 못했습니다.'
            }
            $restart = Invoke-Administrator 'msiexec.exe' ('/i "{0}" /quiet /norestart' -f $msi)
        } finally {
            if ($online) { Remove-Item -LiteralPath $msi -Force -ErrorAction SilentlyContinue }
        }
    }
    $feature = Get-CimInstance Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform'"
    if (!$feature -or $feature.InstallState -ne 1) {
        [void](Invoke-Administrator 'dism.exe' '/Online /Enable-Feature /FeatureName:VirtualMachinePlatform /All /NoRestart')
        $restart = $true
    }
    if ($restart) { Request-Restart; return }
    Remove-ItemProperty -Path $runOnce -Name $runOnceName -ErrorAction SilentlyContinue
    if (!(Test-ModernWsl)) { throw 'WSL2 실행 파일을 확인하지 못했습니다. Windows를 다시 시작한 뒤 설치 도우미를 실행하세요.' }

    $registered = (Get-Distributions) -contains $distro
    if (!$registered) {
        $location = Join-Path $env:LOCALAPPDATA 'FlowFormWsl\OpenFOAM14'
        try {
            if ($online) {
                Write-Host 'Canonical 공식 서버에서 Ubuntu 24.04를 받습니다.'
                $archive = Join-Path $profileDir 'ubuntu-setup.wsl'
                Save-UbuntuImage $archive
            } else {
                Write-Host 'Ubuntu 24.04와 OpenFOAM v14 환경을 가져옵니다.'
                $image = Get-Content -LiteralPath (Join-Path $payload 'image.json') -Raw | ConvertFrom-Json
                if ($image.archive -notin 'openfoam14.tar.xz','openfoam14.tar.gz') { throw '올바른 OpenFOAM 이미지가 필요합니다.' }
                $archive = Join-Path $payload $image.archive
                if ((Get-FileHash -LiteralPath $archive).Hash -ne $image.sha256) { throw 'OpenFOAM 이미지의 무결성 확인에 실패했습니다.' }
            }
            New-Item -ItemType Directory -Path $location -Force | Out-Null
            & $wsl --import $distro $location $archive --version 2
            if ($LASTEXITCODE -ne 0 -or (Get-Distributions) -notcontains $distro) {
                throw 'WSL2에서 Ubuntu를 가져오지 못했습니다. BIOS/UEFI 가상화와 Windows 디스크 여유 공간을 확인해 주세요.'
            }
        } finally {
            if ($online -and $archive) { Remove-Item -LiteralPath $archive -Force -ErrorAction SilentlyContinue }
        }
    }

    $launch = '"{0}"' -f (Join-Path $PSScriptRoot 'installed_launch.py')
    if ($Repair -or !$registered -or !(Test-Path -LiteralPath $state)) {
        if ($online) {
            Write-Host 'OpenFOAM Foundation 공식 패키지로 OpenFOAM v14를 준비합니다.'
            if (!(Invoke-LinuxSetup 'install-openfoam.sh' 'FLOWFORM_OPENFOAM14_READY')) {
                throw 'OpenFOAM v14 설치에 실패했습니다. 위의 오류를 확인해 주세요.'
            }
            & $wsl --distribution $distro --user root --cd / --exec test -c /dev/dxg
            if ($LASTEXITCODE -eq 0) {
                & $wsl --distribution $distro --user root --cd / --exec /usr/lib/wsl/lib/nvidia-smi -L
                if ($LASTEXITCODE -eq 0) {
                    Write-Host 'NVIDIA 라이브러리 약관'
                    Write-Host 'https://docs.nvidia.com/cuda/cudss/latest/license.html'
                    Write-Host 'https://docs.nvidia.com/cuda/eula/index.html'
                    if ((Read-Host 'NVIDIA 약관을 확인하고 GPU 압력 가속을 설치할까요? (Y/N)') -match '^[Yy]$') {
                        if (!(Invoke-LinuxSetup 'install-gpu-online.sh' 'FLOWFORM_GPU_BUILD_READY')) {
                            Write-Host 'GPU 준비에 실패해 CPU로 진행합니다. 시작 메뉴에서 다시 시도할 수 있습니다.' -ForegroundColor Yellow
                            $env:FLOWFORM_WSL_GPU_DISABLED = '1'
                        }
                    } else {
                        $env:FLOWFORM_WSL_GPU_DISABLED = '1'
                    }
                }
            }
        }
        Write-Host '작은 직선 유로에서 CPU와 GPU 압력 솔버를 시험합니다.'
        $env:FLOWFORM_WSL_DISTRO = $distro
        $env:FLOWFORM_PROFILE_DIR = $profileDir
        & (Join-Path $runtime 'python.exe') (Join-Path $PSScriptRoot 'verify-integrated.py') $profileDir
        if ($LASTEXITCODE -ne 0) { throw 'OpenFOAM CPU 검증에 실패했습니다. 위의 오류와 아래 설치 기록을 확인해 주세요.' }
        Remove-Item Env:\FLOWFORM_WSL_DISTRO,Env:\FLOWFORM_PROFILE_DIR
        Remove-Item Env:\FLOWFORM_WSL_GPU_DISABLED -ErrorAction SilentlyContinue
        $launch += ' --setup-example'
    }
    Write-Host '설치가 완료되었습니다. FlowForm을 엽니다.' -ForegroundColor Green
    Start-Process -FilePath (Join-Path $runtime 'pythonw.exe') -ArgumentList $launch
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    Write-Host "설치 기록  $log"
    Write-Host '문제를 해결한 뒤 시작 메뉴의 FlowForm - OpenFOAM setup에서 이어서 실행할 수 있습니다.'
    Read-Host 'Enter를 누르면 닫습니다' | Out-Null
    exit 1
} finally {
    if ($ownsLock) {
        Stop-Transcript -ErrorAction SilentlyContinue | Out-Null
        $lock.ReleaseMutex()
    }
    $lock.Dispose()
}
