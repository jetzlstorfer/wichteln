#Requires -Version 7
<#
.SYNOPSIS
  Publishes a locally built package to an existing Flex Consumption app. Does not provision infrastructure.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Subscription,
  [Parameter(Mandatory)][string]$FunctionAppName,
  [string]$ResourceGroup = 'rg-wichteln',
  [string]$Package = (Join-Path $PSScriptRoot '../dist/wichteln.zip')
)

$ErrorActionPreference = 'Stop'
$target = @('--subscription', $Subscription, '--resource-group', $ResourceGroup, '--name', $FunctionAppName)
$site = az resource show @target --resource-type Microsoft.Web/sites --api-version 2024-04-01 --query properties -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or !$site.defaultHostName -or $site.functionAppConfig.runtime.name -ne 'node') {
  throw 'Expected an existing Node.js Flex Consumption app.'
}
if ($site.functionAppConfig.scaleAndConcurrency.alwaysReady | Where-Object { $_.instanceCount -gt 0 }) {
  throw 'Always-ready instances are enabled. Check idle costs before publishing.'
}

az functionapp deployment source config-zip @target --src $Package --build-remote false -o none
if ($LASTEXITCODE -ne 0) { throw 'Function App package deployment failed.' }

$url = "https://$($site.defaultHostName)"
$health = Invoke-RestMethod "$url/api/health" -MaximumRetryCount 6 -RetryIntervalSec 10 -TimeoutSec 30
if ($health.ok -ne $true) { throw 'Table Storage health check failed.' }
$homepage = Invoke-WebRequest "$url/" -MaximumRetryCount 3 -RetryIntervalSec 5 -TimeoutSec 30
if ($homepage.Content -notmatch 'id="root"') { throw 'The root URL did not serve the Wichteln app.' }
$functions = az functionapp function list @target --query '[].name' -o tsv
if ($LASTEXITCODE -ne 0 -or !($functions -match '(^|/)maintenance$') -or !($functions -match '(^|/)web$')) {
  throw 'The HTTP and maintenance triggers were not both indexed.'
}
Write-Host "Deployed $url"
