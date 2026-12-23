/**
 * `/api/portal` (`api/server.ts`): who the way past the tunnel is opened for. The caller is the socket's
 * address and nothing a request can say changes it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { buildServer, type ServerContext } from '../src/api/server.ts';
import { DEFAULT_CONFIG } from '../src/config.ts';
import type { CaptivePortal, PortalView } from '../src/core/captive-portal.ts';
import { openDatabase } from '../src/state/db.ts';
import { createStore } from '../src/state/store.ts';
import { scratchDir } from './helpers/scratch.ts';

const VIEW: PortalView = {
  state: 'sign-in',
  detail: 'the network answers with its own page',
  uplink: 'wfwan0',
  signInUrl: 'http://login.example/start',
  checkedSecondsAgo: 1,
  window: { client: '10.44.0.120', secondsRemaining: 600, allowed: ['login.example'], refused: [{ host: 'cdn.example', onPage: true, asked: 0 }] },
};

async function harness(portal: CaptivePortal | null) {
  const directory = await scratchDir('wayfarer-portal-');
  const database = openDatabase({ path: join(directory, 'state.db') });
  const store = createStore(database);
  store.setApiEnabled(true);
  const app = await buildServer({
    config: { ...DEFAULT_CONFIG, uiDir: null, stateDir: directory, cacheDir: join(directory, 'cache') },
    platform: { clock: { status: async () => ({ synchronized: true }) }, host: { uptimeSeconds: async () => 4_000 }, journal: { currentBootId: async () => 'boot' } } as unknown as ServerContext['platform'],
    store,
    telemetry: { subscribe: () => () => undefined } as unknown as ServerContext['telemetry'],
    startedAt: new Date(),
    version: 'test',
    buildAt: null,
    ruleSetAges: async () => ({ profileId: null, sets: [] }),
    observers: () => [],
    unresolvedInterfaces: [],
    boundAddresses: [],
    configWarnings: [],
    setLogLevel: () => ({ level: 'info', revertsAt: null }),
    currentLogLevel: () => 'info',
    captivePortal: () => portal,
  });
  const call = async (scopes: ('read' | 'apply')[], method: 'GET' | 'POST', url: string, payload?: object, headers: Record<string, string> = {}) =>
    await app.inject({
      method,
      url,
      remoteAddress: '10.44.0.120',
      headers: { authorization: `Bearer ${store.createToken('t', scopes).token}`, ...headers },
      ...(payload === undefined ? {} : { payload }),
    });
  return { call, close: async () => { await app.close(); database.close(); } };
}

function fake(calls: string[]): CaptivePortal {
  return {
    check: async () => undefined,
    view: () => VIEW,
    open: async (client) => (calls.push(`open ${client}`), { ok: true, view: VIEW }),
    allow: async (host) => (calls.push(`allow ${host}`), { ok: false, code: 'host_not_seen', message: 'not asked for', hint: 'choose one' }),
    close: async () => (calls.push('close'), { ok: true, view: { ...VIEW, window: null } }),
    stop: async () => undefined,
  };
}

test('the way is opened for the socket’s address, whatever the headers say', async (t) => {
  const calls: string[] = [];
  const { call, close } = await harness(fake(calls));
  t.after(close);
  const reply = await call(['apply'], 'POST', '/api/portal/open', undefined, { 'x-forwarded-for': '10.44.0.7', forwarded: 'for=10.44.0.7' });
  assert.equal(reply.statusCode, 200, reply.body);
  assert.deepEqual(reply.json(), VIEW);
  assert.deepEqual(calls, ['open 10.44.0.120']);
});

test('reading needs read; opening, allowing and closing need apply', async (t) => {
  const calls: string[] = [];
  const { call, close } = await harness(fake(calls));
  t.after(close);
  assert.deepEqual((await call(['read'], 'GET', '/api/portal')).json(), VIEW);
  for (const [url, body] of [['/api/portal/open'], ['/api/portal/allow', { host: 'cdn.example' }], ['/api/portal/close']] as [string, object?][]) {
    assert.equal((await call(['read'], 'POST', url, body)).statusCode, 403, url);
  }
  assert.deepEqual(calls, []);
});

test('a refusal is a 409 with its reason, and before the watcher exists the answer is 503', async (t) => {
  const { call, close } = await harness(fake([]));
  t.after(close);
  const refused = await call(['apply'], 'POST', '/api/portal/allow', { host: 'cdn.example' });
  assert.equal(refused.statusCode, 409);
  assert.equal(refused.json().error.code, 'host_not_seen');
  const early = await harness(null);
  t.after(early.close);
  assert.equal((await early.call(['read'], 'GET', '/api/portal')).statusCode, 503);
});
