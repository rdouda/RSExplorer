# Builds RSExplorer and its installer into .\dist
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
cargo build --release -p rsexplorer
if ($LASTEXITCODE) { throw 'The app did not build.' }
cargo build --release -p rsexplorer-setup
if ($LASTEXITCODE) { throw 'The installer did not build.' }
New-Item -ItemType Directory -Force dist | Out-Null
Copy-Item target\release\rsexplorer-setup.exe dist\RSExplorer-Setup.exe -Force
Get-Item dist\RSExplorer-Setup.exe | Select-Object Name, @{ n = 'MB'; e = { [math]::Round($_.Length / 1MB, 1) } }
