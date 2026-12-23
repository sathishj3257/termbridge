# Copies an installed VcXsrv into vendor/vcxsrv so `npm run dist` bundles it with the app.
$ErrorActionPreference = 'Stop'
$candidates = @("$env:ProgramFiles\VcXsrv", "${env:ProgramFiles(x86)}\VcXsrv")
$src = $candidates | Where-Object { Test-Path (Join-Path $_ 'vcxsrv.exe') } | Select-Object -First 1
if (-not $src) { throw 'VcXsrv is not installed. Install it first: winget install marha.VcXsrv' }
$dst = Join-Path (Split-Path $PSScriptRoot -Parent) 'vendor\vcxsrv'
if (Test-Path $dst) { Remove-Item -Recurse -Force $dst }
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force
Write-Host "Copied $src -> $dst"
