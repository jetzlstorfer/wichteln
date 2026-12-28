import { fileURLToPath } from 'node:url';
import { app, type HttpRequest, type HttpResponseInit, type TimerHandler } from '@azure/functions';
import { runMaintenance } from './maintenance';
import { createWebApp } from './static';
import { openStorage } from './storage';

const clientDir = fileURLToPath(new URL('./client/', import.meta.url));

async function initialize() {
  return createWebApp(await openStorage(), clientDir);
}

let webApp: ReturnType<typeof initialize> | undefined;

async function web(request: HttpRequest): Promise<HttpResponseInit> {
  // Share initialization across concurrent requests, but allow retry after a failed cold start.
  webApp ??= initialize().catch((error) => {
    webApp = undefined;
    throw new Error(`Storage initialization failed: ${error instanceof Error ? error.name : 'UnknownError'}`);
  });
  const site = await webApp;
  const { method, headers } = request;
  const response = await site.fetch(new Request(request.url, {
    method, headers,
    ...(method !== 'GET' && method !== 'HEAD' && request.body ? { body: request.body, duplex: 'half' as const } : {}),
  }));
  return { status: response.status, headers: response.headers, body: response.body };
}

app.http('web', {
  authLevel: 'anonymous',
  route: '{*path}',
  methods: ['GET', 'HEAD', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  handler: web,
});

const maintenance: TimerHandler = async (_timer, context) => {
  try {
    const { purged, deleted } = await runMaintenance(await openStorage());
    context.log(`[wichteln] maintenance: ${purged} purged, ${deleted} deleted`);
  } catch (error) {
    // Signal failure for the retry policy without passing storage URLs or records to the host.
    throw new Error(`Maintenance failed: ${error instanceof Error ? error.name : 'UnknownError'}`);
  }
};

app.timer('maintenance', {
  schedule: '0 0 2 * * *',
  retry: { strategy: 'fixedDelay', maxRetryCount: 3, delayInterval: { minutes: 1 } },
  handler: maintenance,
});
