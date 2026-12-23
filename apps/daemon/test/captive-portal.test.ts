/**
 * Signing in to a network that asks for it (`core/captive-portal.ts`), against a network that exists only
 * here. What the kernel does with the way it opens is `test/netns/captive-portal.sh`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_PORTAL_PROBES, follow, portalProbes, watchCaptivePortal } from '../src/core/captive-portal.ts';
import { answerWithout, buildQuery, readQuestion } from '../src/core/dns-message.ts';
import { createObserverRegistry } from '../src/core/observers.ts';
import type { PortalAnswer, PortalDevice } from '../src/platform/portal.ts';

const PROBE = 'http://probe.example/generate_204';
const PAGE = 'http://login.example/start?session=1';
const CLIENT = '10.44.0.120';
const page = (body: string): PortalAnswer => ({ ok: true, status: 200, location: null, body });
const redirect = (location: string): PortalAnswer => ({ ok: true, status: 302, location, body: '' });
const NOTHING: PortalAnswer = { ok: true, status: 204, location: null, body: '' };

function bench() {
  const state = {
    clock: 0,
    applying: false,
    names: false as boolean | null,
    prove: true,
    lan: '10.44.0.1/24' as string | null,
    uplink: { interfaceName: 'wan0', address: '192.168.77.2', cidr: '192.168.77.2/24', gateway: '192.168.77.1', resolvers: ['192.168.77.1'] } as Awaited<ReturnType<PortalDevice['uplink']>>,
    pages: new Map<string, PortalAnswer>([
      [PROBE, redirect(PAGE)],
      [PAGE, page('<script src="https://cdn.example/a.js"></script><a href="/terms">')],
    ]),
    names4: new Map<string, string[]>([['login.example', ['10.200.0.5']], ['cdn.example', ['198.51.100.7']]]),
    openFails: false,
  };
  const asked: string[] = [];
  const log: string[] = [];
  const events: { kind: string; summary: string }[] = [];
  let answer: ((query: Buffer) => Promise<Buffer | null>) | null = null;
  let signedIn = 0;
  const device: PortalDevice = {
    uplink: async () => state.uplink,
    get: async (url) => {
      asked.push(url);
      return state.pages.get(url) ?? { ok: false, reason: 'ETIMEDOUT' };
    },
    resolve: async (host) => (/^[0-9.]+$/.test(host) ? [host] : (state.names4.get(host) ?? [])),
    open: async (client) => {
      if (state.openFails) throw new Error('No such file or directory');
      log.push(`open ${client}`);
    },
    admit: async (client, addresses) => void log.push(`admit ${client} ${addresses.join(',')}`),
    close: async () => void log.push('close'),
    relay: async (address, port, handler) => {
      log.push(`relay ${address}:${String(port)}`);
      answer = handler;
      return { close: () => void (answer = null) };
    },
    forward: async (query) => {
      const question = readQuestion(query)!;
      const reply = answerWithout(query, question, 'empty');
      const addresses = state.names4.get(question.name) ?? [];
      reply.writeUInt16BE(addresses.length, 6);
      return Buffer.concat([reply, ...addresses.map((a) => Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 1, 0, 4, ...a.split('.').map(Number)]))]);
    },
  };
  const observers = createObserverRegistry({ monotonicMs: () => state.clock });
  const portal = watchCaptivePortal({
    observers,
    device,
    target: () => ({ lan: state.lan, endpoints: [PROBE], namesProveTunnel: state.prove }),
    namesAnswer: () => state.names,
    applying: () => state.applying,
    record: (event) => void events.push(event),
    onSignedIn: () => void (signedIn += 1),
    now: () => state.clock,
    start: false,
  });
  const ask = async (name: string, type = 1): Promise<Buffer | null> => (answer === null ? null : await answer(buildQuery(9, name, type)));
  return { portal, state, asked, log, events, ask, relayOpen: () => answer !== null, signedIn: () => signedIn, kinds: () => events.map((e) => e.kind) };
}

const rcode = (reply: Buffer | null): number => reply![3]! & 0x0f;

test('while names resolve through the tunnel nothing is asked outside it', async () => {
  const b = bench();
  b.state.names = true;
  await b.portal.check();
  assert.deepEqual(b.asked, []);
  assert.equal(b.portal.view().state, 'online');
});

test('names that the network itself could be answering prove nothing, so the question is asked, once a minute', async () => {
  const b = bench();
  Object.assign(b.state, { names: true, prove: false });
  b.state.pages.set(PROBE, NOTHING);
  await b.portal.check();
  b.state.clock += 15_000;
  await b.portal.check();
  assert.equal(b.asked.length, 1);
  b.state.clock += 60_000;
  await b.portal.check();
  assert.equal(b.asked.length, 2);
});

test('a network with its own page is found, recorded once, and nothing is opened for anybody', async () => {
  const b = bench();
  await b.portal.check();
  await b.portal.check();
  assert.equal(b.portal.view().state, 'sign-in');
  assert.equal(b.portal.view().signInUrl, PAGE);
  assert.deepEqual(b.kinds(), ['portal.found']);
  assert.doesNotMatch(JSON.stringify(b.events), /session=1/, 'the ring does not keep the session');
  assert.deepEqual(b.log, []);
});

test('no answer at all is not a sign-in', async () => {
  const b = bench();
  b.state.pages.clear();
  await b.portal.check();
  assert.equal(b.portal.view().state, 'no-answer');
  b.state.uplink = null;
  await b.portal.check();
  assert.equal(b.portal.view().state, 'no-uplink');
});

test('opening lets the one device reach the page, and lists what the page needs and does not get', async () => {
  const b = bench();
  const result = await b.portal.open(CLIENT);
  assert.ok(result.ok);
  assert.deepEqual(b.log.slice(-3), ['relay 10.44.0.1:8053', `open ${CLIENT}`, `admit ${CLIENT} 10.200.0.5`]);
  assert.deepEqual(result.view.window?.allowed, ['login.example']);
  assert.deepEqual(result.view.window?.refused, [{ host: 'cdn.example', onPage: true, asked: 0 }]);

  assert.equal(rcode(await b.ask('login.example')), 0);
  assert.equal(rcode(await b.ask('mail.example')), 5);
  assert.equal((await b.ask('login.example', 28))!.readUInt16BE(6), 0, 'no IPv6 address: it could not be reached');
  assert.deepEqual(b.portal.view().window?.refused.map((entry) => entry.host), ['cdn.example', 'mail.example']);
});

test('a name is added only when the page or the device asked for it, and its address before its answer', async () => {
  const b = bench();
  await b.portal.open(CLIENT);
  const other = await b.portal.allow('anything.example');
  assert.equal(other.ok ? null : other.code, 'host_not_seen');
  assert.ok((await b.portal.allow('cdn.example')).ok);
  assert.equal(b.log.at(-1), `admit ${CLIENT} 198.51.100.7`);
  assert.equal(rcode(await b.ask('cdn.example')), 0);
  // The address moves; the relay follows it.
  b.state.names4.set('cdn.example', ['198.51.100.8']);
  await b.ask('cdn.example');
  assert.equal(b.log.at(-1), `admit ${CLIENT} 198.51.100.8`);
});

test('a page name pointing into this device’s own network or at itself opens nothing', async () => {
  const b = bench();
  b.state.names4.set('login.example', ['10.44.0.1', '127.0.0.1', '0.0.0.0', '224.0.0.1']);
  await b.portal.open(CLIENT);
  await b.ask('login.example');
  assert.deepEqual(b.log.filter((line) => line.startsWith('admit')), []);
});

test('only a device on the access point can be let out, and never this device', async () => {
  const b = bench();
  for (const caller of ['192.168.77.50', '127.0.0.1', '10.44.0.1', '::1']) {
    const result = await b.portal.open(caller);
    assert.equal(result.ok ? null : result.code, 'not_an_access_point_client', caller);
  }
  assert.deepEqual(b.log, []);
});

test('with nothing to sign in to, or an apply running, nothing is opened', async () => {
  const b = bench();
  b.state.pages.set(PROBE, NOTHING);
  const none = await b.portal.open(CLIENT);
  assert.equal(none.ok ? null : none.code, 'nothing_to_sign_in_to');
  b.state.applying = true;
  const busy = await b.portal.open(CLIENT);
  assert.equal(busy.ok ? null : busy.code, 'apply_in_progress');
  assert.deepEqual(b.log, []);
});

test('a page inside the network this device serves is refused with the reason', async () => {
  const b = bench();
  b.state.pages.set(PROBE, redirect('http://10.44.0.7/login'));
  const result = await b.portal.open(CLIENT);
  assert.equal(result.ok ? null : result.code, 'portal_not_opened');
  assert.match(result.ok ? '' : result.message, /inside the network this device serves/);
});

test('when the way cannot be opened, no half of it is left', async () => {
  const b = bench();
  b.state.openFails = true;
  const result = await b.portal.open(CLIENT);
  assert.equal(result.ok ? null : result.code, 'portal_not_opened');
  assert.equal(b.relayOpen(), false);
  assert.equal(b.log.at(-1), 'close');
  assert.equal(b.portal.view().window, null);
});

test('the network letting traffic through closes the way and wakes the tunnels', async () => {
  const b = bench();
  await b.portal.open(CLIENT);
  await b.portal.check();
  assert.equal(b.signedIn(), 0);
  assert.equal(b.log.at(-1), `admit ${CLIENT} 10.200.0.5`, 'put back in case the firewall was reloaded');
  b.state.pages.set(PROBE, NOTHING);
  await b.portal.check();
  assert.equal(b.portal.view().window, null);
  assert.equal(b.relayOpen(), false);
  assert.equal(b.log.at(-1), 'close');
  assert.equal(b.signedIn(), 1);
  assert.deepEqual(b.kinds(), ['portal.found', 'portal.opened', 'portal.closed', 'portal.signed-in']);
});

test('the way closes when time runs out, when an apply starts, when the uplink moves and on stop', async () => {
  for (const [why, change] of [
    ['time', (b: ReturnType<typeof bench>) => void (b.state.clock += 600_000)],
    ['apply', (b: ReturnType<typeof bench>) => void (b.state.applying = true)],
    ['uplink', (b: ReturnType<typeof bench>) => void (b.state.uplink = { ...b.state.uplink!, address: '192.168.78.2' })],
    ['gone', (b: ReturnType<typeof bench>) => void (b.state.uplink = null)],
  ] as const) {
    const b = bench();
    await b.portal.open(CLIENT);
    change(b);
    await b.portal.check();
    assert.equal(b.portal.view().window, null, why);
    assert.equal(b.log.at(-1), 'close', why);
    assert.equal(b.signedIn(), 0, why);
  }
  const b = bench();
  await b.portal.open(CLIENT);
  await b.portal.stop();
  assert.equal(b.relayOpen(), false);
});

test('the page stays on screen while the network is silent in the middle of a sign-in', async () => {
  const b = bench();
  await b.portal.open(CLIENT);
  b.state.pages.clear();
  await b.portal.check();
  assert.equal(b.portal.view().state, 'no-answer');
  assert.equal(b.portal.view().signInUrl, PAGE);
  assert.notEqual(b.portal.view().window, null);
});

test('the network is followed through redirects and a page that refreshes itself; the browser gets the first step', async () => {
  const pages = new Map<string, PortalAnswer>([
    ['http://a.example/', page(`<meta http-equiv="refresh" content="0; url=https://b.example/x?a=1&amp;b=2">`)],
    ['https://b.example/x?a=1&b=2', page(`<script>go("https:\\/\\/pay.example\\/")</script>`)],
  ]);
  const found = await follow(PROBE, { status: 302, location: 'http://a.example/', body: '' }, async (url) => pages.get(url) ?? { ok: false, reason: 'x' });
  assert.equal(found.url, 'http://a.example/');
  assert.deepEqual([...found.hosts], ['a.example', 'b.example']);
  assert.deepEqual([...found.mentioned], ['pay.example']);
});

test('a page served in place of the answer is opened at the address that was asked', async () => {
  const found = await follow(PROBE, { status: 200, location: null, body: '<form>' }, async () => ({ ok: false, reason: 'x' }));
  assert.equal(found.url, PROBE);
  assert.deepEqual([...found.hosts], ['probe.example']);
});

test('an address that is not a page is never handed to a browser, and a loop ends', async () => {
  const script = await follow(PROBE, { status: 302, location: 'javascript:alert(1)', body: '' }, async () => ({ ok: false, reason: 'x' }));
  assert.equal(script.url, PROBE);
  let asked = 0;
  await follow(PROBE, { status: 302, location: 'http://a.example/0', body: '' }, async () => redirect(`http://a.example/${String((asked += 1))}`));
  assert.ok(asked <= 5);
});

test('only addresses that promise an empty 204 are asked; a profile with none gets the defaults', () => {
  assert.deepEqual(portalProbes(['https://x.example/generate_204', 'http://x.example/', PROBE]), [PROBE]);
  assert.deepEqual(portalProbes(['http://x.example/ok']), DEFAULT_PORTAL_PROBES);
});
