# Wichteln on Azure Functions

Production is **https://wichteln.jetzlstorfer.org**. Cloudflare provides DNS
only. Azure terminates HTTPS and runs one Linux **Flex Consumption** app
(FC1, Node 24, 512 MB, up to 40 instances, no always-ready instances).

| Resource in `rg-wichteln` (West Europe) | Purpose |
| --- | --- |
| `wichteln-fn-4uxkwgzlvnafy` on `wichteln-flex` | Same-origin PWA, API and daily cleanup from one ZIP |
| `st4uxkwgzlvnafy` | Three application tables, private deployment blobs and Functions host state |
| `wichteln-identity` | Runtime and package storage access via managed identity |
| `wichteln-github` | GitHub Actions OIDC, Website Contributor scoped to the Function App |

`server/src/functions.ts` registers two triggers:

- `web` serves the bundled Vite client, personalized invitation previews, PWA
  manifest and Hono API. The host route prefix is empty because Hono already
  owns `/api`. Do not add a second `/api` prefix. The HTTP trigger uses anonymous
  Functions auth; the application still validates each private link.
- `maintenance` runs at 02:00 UTC daily, with up to three one-minute retries.
  Table Storage has no automatic entity expiry. Keep one scheduler active even
  out of season. The timer purges wishes, messages and profile text more than
  60 days after the exchange, deletes rounds more than 400 days after the
  exchange (or creation if undated), and sweeps obsolete rows. Cutoffs use
  the Vienna calendar date.

Compute can scale to zero. The first request after inactivity can be slower.
Static files are also HTTP executions. Fingerprinted assets are immutable for
one year, images and icons cache for a week, and private pages and API responses
use `no-store`.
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

## Storage and identity

`main.bicep` derives names from `uniqueString(resourceGroup().id, namePrefix)`.
Keep the subscription, resource group and `wichteln` prefix stable. The
Standard_LRS account holds `WichtelnRounds`, `WichtelnLinks` and `WichtelnRates`.
Deploying code does not require exporting data, changing the schema or
regenerating links. **Never delete the resource group or storage account as
part of a release or rollback.** LRS is not a backup. Arrange private backups
and test restoration separately; the templates do not create a backup job.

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

## Infrastructure changes

Run the following PowerShell setup from the repository root. Use a principal
permitted to create role assignments for infrastructure, not the CI identity.

```powershell
$sub = '<approved subscription ID>'
$rg = 'rg-wichteln'
$app = 'wichteln-fn-4uxkwgzlvnafy'
$target = @('--subscription', $sub, '--resource-group', $rg)
```

For infrastructure changes only, review the preview first. Stop if it would
replace the account, tables or runtime identity. Use incremental mode; DNS,
the custom hostname and its managed TLS binding are managed separately.

```powershell
az deployment group what-if @target --parameters .\infra\main.bicepparam
# Only after review and approval:
az deployment group create @target --mode Incremental --name wichteln-flex --parameters .\infra\main.bicepparam --query properties.outputs
```

`main.bicepparam` enables daily maintenance. If provisioning a second app
against the same tables, override `enableMaintenance=false` on that app
until the original scheduler is disabled and drained.

## DNS and HTTPS

In Cloudflare's `jetzlstorfer.org` zone, use these records with TTL Auto:

| Type | Name | Value |
| --- | --- | --- |
| CNAME | `wichteln` | `wichteln-fn-4uxkwgzlvnafy.azurewebsites.net` (DNS only, no proxy or flattening) |
| TXT | `asuid.wichteln` | The site's `customDomainVerificationId`, obtained below |

```powershell
az resource show @target --name $app --resource-type Microsoft.Web/sites --api-version 2025-03-01 --query properties.customDomainVerificationId -o tsv
```

Keep the [verification TXT record](https://learn.microsoft.com/azure/app-service/app-service-web-tutorial-custom-domain)
for domain protection. For a new binding, publish the TXT first, then add
`wichteln.jetzlstorfer.org` under **Function App > Custom domains**. With the
direct CNAME in place, issue a free [site-scoped App Service managed certificate](https://learn.microsoft.com/azure/azure-functions/flex-consumption-how-to#configure-site-scoped-certificates)
and bind it with **SNI SSL**. Keep the direct CNAME for automatic renewal.
The ARM resources are `Microsoft.Web/sites/certificates` and
`Microsoft.Web/sites/hostNameBindings`, not a shared webspace certificate.

Use the custom domain for invitations and installed PWAs. If a saved link uses
a retired generated hostname, privately replace only its hostname with
`wichteln.jetzlstorfer.org`; do not paste the full link into a support ticket.

## Production checks

After a release, check the custom domain with normal TLS verification.
`/api/live` checks HTTP handling; `/api/health` also reads all three tables.
Neither proves the timer completed. These checks do not create rounds.

```powershell
$base = 'https://wichteln.jetzlstorfer.org'
if (!(Invoke-RestMethod "$base/api/health").ok) { throw 'Storage unavailable' }
if ((Invoke-WebRequest "$base/").Content -notmatch 'id="root"') { throw 'Missing app shell' }
az functionapp function list @target --name $app --query '[].{name:name,disabled:isDisabled,schedule:config.bindings[0].schedule}' -o table
```

Both functions should be enabled. `AzureWebJobs.maintenance.Disabled` must
be `false` in production. Check scheduled execution outcomes separately;
retain only aggregate counts or error categories, not request URLs. Never
invoke the production timer as a smoke test: it deletes expired content.

## GitHub Actions

PRs and `main` run `npm run verify`, test the ZIP with Core Tools, lint the
workflow and compile infrastructure. The `main` artifact is retained for seven
days. **Deployment is skipped until `AZURE_FUNCTION_APP_NAME` is configured.**
After setup, pushes and manual dispatches on `main` publish that exact tested
package using OIDC. PRs cannot deploy. There is no infrastructure deployment,
DNS change, table migration or teardown in CI.

For one-time setup, `github-actions.bicep` grants the separate `wichteln-github`
identity Website Contributor only on this Function App. No resource-group
Contributor or storage data role is needed for CI. Use the variables from
**Infrastructure changes** and the exact GitHub subject prefix (including
immutable IDs where enabled); the template adds `:ref:refs/heads/main`.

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

## Roll back a release

Choose a successful `main` CI run with a known-good, compatible Functions
package. Verify its commit and job results before publishing. Use a fresh
download directory, not an unrelated local build.

```powershell
$run = '<successful CI run ID>'
gh run view $run --json headSha,headBranch,conclusion,jobs
# After verification and approval:
$dir = Join-Path $env:TEMP "wichteln-$run"
if (Test-Path $dir) { throw 'Choose an empty download location' }
gh run download $run --name wichteln --dir $dir
if ($LASTEXITCODE -ne 0) { throw 'Artifact download failed' }
.\infra\deploy.ps1 -Subscription $sub -ResourceGroup $rg -FunctionAppName $app -Package (Join-Path $dir 'wichteln.zip')
```

The script checks the generated hostname, storage health, app shell and
trigger registration. Repeat the production checks above. If the artifact
has expired, revert the faulty code through normal review and CI instead.
Do not change DNS, restore tables or start a second scheduler to roll back code.
