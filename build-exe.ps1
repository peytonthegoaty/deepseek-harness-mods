# Builds the repository and packages the unsigned Windows desktop app (win-unpacked).
# Needs: PowerShell 7 (pwsh), Visual Studio C++ tools, and the JS copy of pnpm in %USERPROFILE%\.dsh-tools.
[System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal'
$vs = & "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
$env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
cmd /c "`"$vs\VC\Auxiliary\Build\vcvars64.bat`" >nul 2>nul && set" 2>$null | ForEach-Object { if ($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1], $matches[2]) } }
# Visual Studio 18 rejects the /await option one native helper uses unless this is defined.
$env:CL = '/D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS'
# The packager re-runs pnpm through node, which cannot run the standalone pnpm.exe.
$env:npm_execpath = "$env:USERPROFILE\.dsh-tools\node_modules\pnpm\bin\pnpm.cjs"
# The packager runs the workspace build itself, so it is not run separately here.
Get-Process 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
Set-Location $PSScriptRoot\apps\desktop
node $env:npm_execpath exec tsx scripts/package-target.ts win-x64 --dir --unsigned
exit $LASTEXITCODE
