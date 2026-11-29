# Exercise the pending reboot branch without changing Windows features or the registry.
$ErrorActionPreference = 'Stop'
$testDirectory = Join-Path ([IO.Path]::GetTempPath()) ('flowform-restart-' + [guid]::NewGuid().ToString('N'))
$previousLocalAppData = $env:LOCALAPPDATA
$boot = [datetime]::new(2026, 11, 29, 1, 0, 0)
$testState = @{resumeCommand=$null}

function Get-CimInstance($ClassName) {
    if ($ClassName -ne 'Win32_OperatingSystem') { throw 'Unexpected setup branch.' }
    @{LastBootUpTime=$boot}
}
function New-Item($Path, $ItemType, [switch]$Force) {
    if ($Path -like 'HKCU:*') { return }
    Microsoft.PowerShell.Management\New-Item -ItemType $ItemType -Path $Path -Force:$Force
}
function Set-ItemProperty($Path, $Name, $Value) {
    if ($Path -notlike 'HKCU:*\RunOnce' -or $Name -ne 'FlowFormIntegratedSetup') { throw 'Unexpected registry target.' }
    $testState.resumeCommand = $Value
}
function Read-Host($Prompt) {
    if ($Prompt -notlike '*Y/N*') { throw 'The setup did not reach the restart prompt.' }
    'N'
}

try {
    $env:LOCALAPPDATA = $testDirectory
    $profileDir = Join-Path $testDirectory 'FlowFormInstalled'
    New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $profileDir 'openfoam-integrated-restart.txt') -Value $boot.ToString('o')
    & (Join-Path $PSScriptRoot 'setup-integrated.ps1')
    if ($testState.resumeCommand -notmatch '^powershell\.exe .* -File ".+setup-integrated\.ps1"$') {
        throw "The continuation command was invalid: $($testState.resumeCommand)"
    }
    Write-Output 'The pending reboot preserves the continuation and does not proceed to import.'
} finally {
    $env:LOCALAPPDATA = $previousLocalAppData
    if ([IO.Directory]::Exists($testDirectory)) {
        Get-ChildItem -LiteralPath (Join-Path $testDirectory 'FlowFormInstalled') -File | Remove-Item
        Remove-Item -LiteralPath (Join-Path $testDirectory 'FlowFormInstalled')
        Remove-Item -LiteralPath $testDirectory
    }
}
