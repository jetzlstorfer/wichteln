#Requires -Version 7
$ErrorActionPreference = 'Stop'
$dist = Join-Path $PSScriptRoot '../dist'
$zip = Join-Path $dist 'wichteln.zip'
$files = 'host.json', 'package.json', 'functions.js', 'client' | ForEach-Object { Join-Path $dist $_ }
if (-not (Test-Path (Join-Path $dist 'client/index.html'))) { throw 'Build the frontend before packaging.' }
Compress-Archive -LiteralPath $files -DestinationPath $zip -Force
Write-Host "Functions package: $zip"
