import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { TableServiceClient } from '@azure/data-tables';

async function freePort() {
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const address = listener.address();
  if (!address || typeof address === 'string') throw new Error('Cannot allocate local emulator port');
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return address.port;
}
const functions = process.argv.includes('--functions');
const port = await freePort();
const blobPort = functions ? await freePort() : undefined;
const queuePort = functions ? await freePort() : undefined;
const directory = await mkdtemp(path.join(tmpdir(), 'wichteln-table-tests-'));
const key = randomBytes(64).toString('base64');
const connection = `DefaultEndpointsProtocol=http;AccountName=wichtelntest;AccountKey=${key};TableEndpoint=http://127.0.0.1:${port}/wichtelntest` +
  (functions ? `;BlobEndpoint=http://127.0.0.1:${blobPort}/wichtelntest;QueueEndpoint=http://127.0.0.1:${queuePort}/wichtelntest` : '');
const emulator = spawn(process.execPath, [
  path.resolve('node_modules', 'azurite', 'dist', 'src', functions ? 'azurite.js' : 'table/main.js'),
  ...(functions ? ['--blobHost', '127.0.0.1', '--blobPort', String(blobPort), '--queueHost', '127.0.0.1', '--queuePort', String(queuePort)] : []),
  '--tableHost', '127.0.0.1', '--tablePort', String(port), '--location', directory, '--silent', '--disableTelemetry',
], { env: { ...process.env, AZURITE_ACCOUNTS: `wichtelntest:${key}` }, stdio: ['ignore', 'pipe', 'pipe'] });
let output = '';
emulator.stdout.on('data', (chunk) => { output += chunk; });
emulator.stderr.on('data', (chunk) => { output += chunk; });
const stopped = once(emulator, 'exit');

try {
  const deadline = Date.now() + 90_000;
  const service = TableServiceClient.fromConnectionString(connection, { allowInsecureConnection: true, retryOptions: { maxRetries: 0 } });
  let ready = false;
  while (Date.now() < deadline) {
    if (emulator.exitCode !== null) throw new Error(`Emulator exited before readiness: ${output}`);
    try {
      await service.listTables().next();
      ready = true;
      break;
    } catch (error) {
      if (error.code !== 'ECONNREFUSED') throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  if (!ready) throw new Error(`Emulator did not become ready: ${output}`);
  console.log('Isolated Azurite emulator ready; no Azure resources are used.');
  if (!functions) {
    const tests = spawn(process.execPath, [
      path.resolve('node_modules', 'vitest', 'vitest.mjs'), 'run',
      '--testTimeout=60000', '--hookTimeout=30000',
    ], {
      env: { ...process.env, STORAGE_BACKEND: 'azurite', TEST_TABLE_STORAGE: 'true', AZURITE_CONNECTION_STRING: connection },
      stdio: 'inherit',
    });
    const [code] = await once(tests, 'exit');
    process.exitCode = code ?? 1;
  }
  if (functions || (process.exitCode === 0 && process.argv.includes('--smoke'))) {
    const appPort = await freePort();
    const origin = `http://127.0.0.1:${appPort}`;
    const env = {
      ...process.env, NODE_ENV: 'test', STORAGE_BACKEND: 'azurite', AZURITE_CONNECTION_STRING: connection,
      PORT: String(appPort), HOST: '127.0.0.1', PUBLIC_URL: origin,
      TABLE_ROUNDS: 'SmokeRounds', TABLE_LINKS: 'SmokeLinks', TABLE_RATES: 'SmokeRates',
    };
    const cwd = functions ? path.join(directory, 'release') : process.cwd();
    if (functions) {
      await mkdir(cwd);
      const zip = path.resolve('dist', 'wichteln.zip');
      if (process.platform === 'win32') execFileSync('tar.exe', ['-xf', zip, '-C', cwd]);
      else execFileSync('unzip', ['-q', zip, '-d', cwd]);
      Object.assign(env, {
        FUNCTIONS_WORKER_RUNTIME: 'node', FUNCTIONS_CORE_TOOLS_TELEMETRY_OPTOUT: '1',
        AzureWebJobsStorage: connection, AzureWebJobsDisableHomepage: 'true', TRUST_PROXY: 'true',
      });
    }
    const server = spawn(functions ? process.env.FUNC_PATH || 'func' : process.execPath,
      functions ? ['start', '--port', String(appPort), '--no-build'] : [path.resolve('dist', 'server', 'index.js')],
      { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    await once(server, 'spawn');
    let serverOutput = '';
    server.stdout.on('data', (chunk) => { serverOutput += chunk; });
    server.stderr.on('data', (chunk) => { serverOutput += chunk; });
    const serverStopped = once(server, 'exit');
    try {
      let healthy = false;
      const readyBy = Date.now() + (functions ? 120_000 : 30_000);
      while (Date.now() < readyBy) {
        if (server.exitCode !== null) throw new Error(`Bundled server exited: ${serverOutput}`);
        try {
          healthy = (await fetch(`${origin}/api/health`)).ok;
          if (healthy) break;
        } catch (error) {
          if (error.cause?.code !== 'ECONNREFUSED') throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!healthy) throw new Error(`Bundled server did not become healthy: ${serverOutput}`);
      const home = await fetch(`${origin}/`);
      const html = await home.text();
      if (!home.ok || !html.includes('id="root"')) throw new Error('Root URL did not serve the app');
      const script = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
      if (!script) throw new Error('Missing JavaScript entry point');
      const js = await fetch(`${origin}${script}`);
      if (!js.ok || !js.headers.get('content-type')?.includes('javascript') || !(await js.text()).length) {
        throw new Error('Application JavaScript was not served');
      }
      if (js.headers.get('cache-control') !== 'public, max-age=31536000, immutable') {
        throw new Error('Fingerprint-based JavaScript caching is missing');
      }
      const icon = await fetch(`${origin}/icons/icon-192.png`);
      const expected = await readFile(path.resolve('dist', 'client', 'icons', 'icon-192.png'));
      if (icon.headers.get('content-type') !== 'image/png' || !expected.equals(Buffer.from(await icon.arrayBuffer()))) {
        throw new Error('Binary asset was missing or corrupted');
      }
      if (icon.headers.get('cache-control') !== 'public, max-age=604800') {
        throw new Error('App icon caching is missing');
      }
      const created = await fetch(`${origin}/api/groups`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Bundled smoke family', organizerName: 'A', exchangeDate: '2020-12-24' }),
      });
      if (created.status !== 201) throw new Error('Bundled server cannot create a round');
      const group = await created.json();
      const admin = await (await fetch(`${origin}/api/admin/${group.adminToken}`)).json();
      const update = await fetch(`${origin}/api/me/${group.participantToken}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ about: 'Smoke test' }),
      });
      if (!update.ok) throw new Error('Personal page update failed');
      const wishUrl = `${origin}/api/me/${group.participantToken}/wishes`;
      const wish = await fetch(wishUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'A book' }),
      });
      if (wish.status !== 201 || !(await fetch(`${wishUrl}/${(await wish.json()).id}`, { method: 'DELETE' })).ok) {
        throw new Error('Could not add and remove a wish');
      }
      const invite = await fetch(`${origin}/einladung/${admin.group.inviteCode}`);
      if (!invite.ok || !(await invite.text()).includes('Einladung zum Wichteln: Bundled smoke family')) {
        throw new Error('Bundled server does not render the stored invitation preview');
      }
      const personal = await fetch(`${origin}/w/${group.participantToken}`);
      if (personal.headers.get('cache-control') !== 'no-store' || personal.headers.get('x-robots-tag') !== 'noindex, nofollow') {
        throw new Error('Bundled server does not protect private page caching/indexing');
      }
      const start = `/w/${group.participantToken}`;
      const manifest = await fetch(`${origin}/manifest.webmanifest?start=${encodeURIComponent(start)}`);
      if ((await manifest.json()).start_url !== start) throw new Error('PWA manifest lost its personal start URL');
      if (functions) {
        const trigger = await fetch(`${origin}/admin/functions/maintenance`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ input: null }),
        });
        if (trigger.status !== 202) throw new Error(`Local host did not accept timer invocation: ${trigger.status}`);
        for (let i = 0; i < 100; i++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
          if ((await fetch(`${origin}/api/admin/${group.adminToken}`)).status === 404) break;
        }
      } else {
        const cleanup = spawn(process.execPath, [path.resolve('dist', 'server', 'index.js'), '--maintenance'], { env, stdio: 'inherit' });
        const [cleanupCode] = await once(cleanup, 'exit');
        if (cleanupCode !== 0) throw new Error('Bundled maintenance command failed');
      }
      if ((await fetch(`${origin}/api/admin/${group.adminToken}`)).status !== 404) throw new Error('Maintenance did not delete expired smoke round');
      console.log(`${functions ? 'Functions ZIP' : 'Node bundle'}: homepage, JS, binary asset, API, invitation, private headers, PWA and cleanup verified.`);
    } finally {
      if (server.exitCode === null) server.kill();
      await serverStopped;
    }
  }
} finally {
  if (emulator.exitCode === null) emulator.kill();
  await stopped;
  await rm(directory, { recursive: true, force: true });
}
