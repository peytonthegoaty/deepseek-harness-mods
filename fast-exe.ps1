# Fast rebuild of the packaged desktop app (about 2-3 minutes instead of ~11).
# Builds the workspace once, then swaps the changed lib/locale/renderer files into the existing
# win-unpacked app's app.asar. Use build-exe.ps1 for the first build, or after dependency or
# package.json changes.
[System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal'
$app = "$PSScriptRoot\apps\desktop\.desktop-build\targets\win-x64\unsigned-artifacts\win-unpacked"
if (-not (Test-Path "$app\resources\app.asar")) { Write-Error 'No packaged app yet: run build-exe.ps1 once first.'; exit 1 }
$vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul 2>nul && set" 2>$null | ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2]) } }
$env:CL = '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS'
$env:npm_execpath = "$env:USERPROFILE\.dsh-tools\node_modules\pnpm\bin\pnpm.cjs"
Set-Location $PSScriptRoot
node $env:npm_execpath run build --profile local
if ($LASTEXITCODE) { exit $LASTEXITCODE }
if ($env:DSH_BUILD_ONLY) { exit 0 }
# The running app locks app.asar.
Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep 2
node scripts/fast-patch-asar.mjs $app
exit $LASTEXITCODE
