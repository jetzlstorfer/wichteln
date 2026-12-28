# Wichteln on Azure Functions

One Linux **Flex Consumption** app (FC1, Node 24, 512 MB, no always-ready
instances) runs two triggers:

- `web` serves the bundled Vite client, personalized invitation previews, PWA
  manifest and Hono API. The host route prefix is empty because Hono already
  owns `/api`. Do not add a second `/api` prefix. The HTTP trigger uses anonymous
  Functions auth; the application still validates each private link.
- `maintenance` runs at 02:00 UTC daily, with up to three one-minute retries.
  Table Storage has no automatic entity expiry. Keep one scheduler active even
  out of season to purge personal content after 60 days and rounds after 400.
  Check failed executions and arrange alerts without collecting request URLs.

Compute can scale to zero. The first request after inactivity can be slower.
Static files are also HTTP executions; browser caching reduces repeat requests.
There is no standing compute reservation or image registry. Stored data, host
leases, deployment packages, cleanup, transactions, egress and any traffic
(including bots or uptime checks) can still cost money. Free grants are shared
per eligible subscription. Avoid periodic probes just to keep the app warm.

## Local checks (no Azure login or deployment)

Use Node 24, PowerShell 7, [Functions Core Tools v4](https://learn.microsoft.com/azure/azure-functions/functions-run-local)
and Azure CLI with Bicep. Run from the repository root:

```powershell
npm ci
npm run verify
.\infra\package.ps1
npm run test:functions
az bicep build --file .\infra\main.bicep --stdout | Out-Null
az bicep build-params --file .\infra\main.bicepparam --stdout | Out-Null
az bicep build --file .\infra\github-actions.bicep --stdout | Out-Null
```

`verify` runs lint, type checks, Vitest, the build, the full Table Storage
suite and a bundled Node smoke test. `package.ps1` includes only `host.json`,
`package.json`, `functions.js` and `client/` in `dist/wichteln.zip`. Repackage
after each build. No remote build or `node_modules` is needed.

`test:functions` extracts that ZIP into a temporary directory (Windows `tar.exe`
or Unix `unzip`), starts Core Tools and private Azurite endpoints on random
ports, and tests the site, assets, API methods, invitation, private headers and
manifest. It invokes the timer through the **local host only** and checks the
expired test round disappears. Set `FUNC_PATH` to the native `func`/`func.exe`
binary if it isn't on PATH or the npm installation uses a Windows command shim.
For ordinary development use `npm run dev:storage` and `npm run dev` instead.

## Runtime resources

`main.bicep` uses the original `uniqueString(resourceGroup().id, namePrefix)`
and `st` prefix. In the same subscription, `rg-wichteln`, West Europe and
`wichteln` prefix this reuses the existing Standard_LRS account, `WichtelnRounds`,
`WichtelnLinks`, `WichtelnRates`, and `wichteln-identity`. No export/import,
schema change or link regeneration is needed. **Never delete the resource group
or storage account to retire the old hosting.** LRS is not a backup.

Shared keys and public blob access stay disabled. The runtime identity has
Storage Table Data Contributor and Storage Blob Data Owner on that account.
The latter is for Functions host state, keys, timer locks and the private
`function-releases` blob location used by Flex package deployment.
`AzureWebJobsStorage__*` and the deployment configuration use managed identity.
Do not add storage secrets, `WEBSITE_RUN_FROM_PACKAGE`, or app settings for
runtime selection: Flex gets Node 24 from `functionAppConfig`.

`PUBLIC_URL` is the canonical origin for previews, not a DNS or TLS binding.
No Application Insights, access logging or Log Analytics workspace is provisioned.
Private URLs, including manifest query strings, contain bearer tokens. Do not
record them in telemetry, logs, screenshots or release output.

## Cutover (operator approval required)

Local testing does **not** change the live site or bill. The following steps
modify Azure and DNS. Use explicit subscription scoping, a current Azure CLI
and a principal allowed to create role assignments. Keep the previous release,
DNS target and certificate details for rollback.

1. Back up the tables privately and verify restoration. Confirm the resource
   group, prefix and current storage name. Review an incremental deployment
   preview; stop if it would replace the account, tables or runtime identity.
   Start with the new timer disabled while the existing job is active.

   ```powershell
   $sub = '<approved subscription ID>'
   $rg = 'rg-wichteln'
   $target = @('--subscription', $sub, '--resource-group', $rg)
   $params = @('--parameters', '.\infra\main.bicepparam', 'enableMaintenance=false')
   az deployment group what-if @target @params
   # Only after approval:
   $outputs = az deployment group create @target --name wichteln-flex @params --query properties.outputs -o json | ConvertFrom-Json
   if ($LASTEXITCODE -ne 0) { throw 'Infrastructure deployment failed' }
   $app = $outputs.appName.value
   $outputs.storageAccountName.value
   $outputs.appUrl.value
   ```

2. Allow time for role propagation. Publish the locally tested ZIP only after
   confirming the storage account. The script checks the target, both trigger
   registrations, the homepage and `/api/health`. It never invokes maintenance.

   ```powershell
   .\infra\deploy.ps1 -Subscription $sub -ResourceGroup $rg -FunctionAppName $app
   ```

3. On the generated hostname verify the UI, static assets, preview metadata,
   private route headers and rate limiting through Azure ingress. Confirm
   `X-Forwarded-For` ends in the trusted client address without logging links.
   Validate `wichteln.jetzlstorfer.org` on the Function App using its **own**
   domain-verification TXT record. Preserve the previous verification record
   during rollback. Point the DNS-only Cloudflare CNAME to the new default
   hostname and bind a [site-scoped managed TLS certificate](https://learn.microsoft.com/azure/azure-functions/flex-consumption-how-to#configure-site-scoped-certificates).
   Verify HTTPS, `/`, `/api/health` and a private test invitation on the
   original domain. Keep the CNAME direct for certificate renewal.
   Custom-domain links, local storage and installed PWAs retain their origin.
   Links using the generated `azurecontainerapps.io` hostname will stop working
   on retirement: privately replace just their hostname before teardown.

4. Stop the old scheduled job and wait for running executions to finish. Enable
   the new timer with the checked-in parameters (`enableMaintenance=true`):

   ```powershell
   az deployment group create @target --name wichteln-flex --parameters .\infra\main.bicepparam -o none
   if ($LASTEXITCODE -ne 0) { throw 'Timer activation failed' }
   ```

   Verify the next scheduled run. For rollback, disable the new timer, restore
   the old job and DNS binding, and leave the shared tables untouched.

5. After acceptance and separate teardown approval, remove the superseded
   `wichteln-maintenance` job, `wichteln-app`, its obsolete certificate and
   dedicated Container Apps environment, and the old Basic registry. Review
   unused role assignments, including the former CI resource-group Contributor
   and registry grants. Incremental Bicep **does not remove** those resources
   or permissions. Check Cost Management after billing catches up.

## GitHub Actions

PRs and `main` run `npm run verify`, test the ZIP with Core Tools, lint the
workflow and compile infrastructure. The `main` artifact is retained for seven
days. **Deployment is skipped until `AZURE_FUNCTION_APP_NAME` is configured.**
After setup, pushes and manual dispatches on `main` publish that exact tested
package using OIDC. PRs cannot deploy. There is no infrastructure deployment,
DNS change, table migration or teardown in CI.

For one-time setup, `github-actions.bicep` grants the separate `wichteln-github`
identity Website Contributor only on this Function App. Reuse the exact
GitHub subject prefix (including immutable IDs where enabled); the template
adds `:ref:refs/heads/main`. Existing broad permissions are not automatically
revoked. With the variables from the cutover, after approval:

```powershell
$oidc = gh api repos/jetzlstorfer/wichteln/actions/oidc/customization/sub | ConvertFrom-Json
if (!$oidc.use_default -or !$oidc.sub_claim_prefix) { throw 'Check GitHub OIDC subject configuration' }
$ci = az deployment group create @target --name wichteln-github-identity --template-file .\infra\github-actions.bicep --parameters "appName=$app" "githubSubjectPrefix=$($oidc.sub_claim_prefix)" --query properties.outputs -o json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'OIDC setup failed' }
gh variable set AZURE_CLIENT_ID --body $ci.clientId.value
gh variable set AZURE_TENANT_ID --body $ci.tenantId.value
gh variable set AZURE_SUBSCRIPTION_ID --body $ci.subscriptionId.value
# Set last, only when ready to release from main:
gh variable set AZURE_FUNCTION_APP_NAME --body $app
```
