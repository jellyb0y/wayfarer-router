/**
 * The client name watch (`core/name-watch.ts`).
 *
 * The incident it answers (bench board, 2026-12-10): foreign names stopped resolving for about a minute,
 * twice, while the tunnel carried traffic, and nothing on the device recorded it. These tests hold the
 * watch to what it promises: an answer of any kind is an answer, one miss is noise, a run of misses is
 * recorded once with its beginning and once with its length, and it never asks the same name twice.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createObserverRegistry } from '../src/core/observers.ts';
import { MISSES_TO_CALL_SILENT, NAME_WATCH_CHECK_MS, probeZone, watchClientNames } from '../src/core/name-watch.ts';

function bench(options: { resolver?: string | null; zone?: string | null } = {}) {
  const events: { kind: string; level: string; summary: string; detail?: unknown }[] = [];
  const asked: { server: string; host: string }[] = [];
  const state = { answered: true, detail: 'ENOTFOUND', clock: 0, applying: false, serial: 0 };
  const observers = createObserverRegistry({ monotonicMs: () => state.clock });
  const watch = watchClientNames({
    observers,
    target: () => ({
      resolver: options.resolver === undefined ? '10.44.0.1' : options.resolver,
      zone: options.zone === undefined ? 'probe.example' : options.zone,
    }),
    ask: async (server, host) => {
      asked.push({ server, host });
      return { answered: state.answered, detail: state.detail, ms: 70 };
    },
    path: async () => 'wf-selector > group > member-1',
    applying: () => state.applying,
    record: (event) => events.push(event),
    now: () => state.clock,
    label: () => `n${String((state.serial += 1))}`,
    start: false,
  });
  const round = async (): Promise<void> => {
    await watch.check();
    state.clock += NAME_WATCH_CHECK_MS;
  };
  const report = () => observers.report().find((entry) => entry.name === 'client-names')!;
  return { watch, state, events, asked, round, report };
}

test('a name that does not exist is an answer, and a steady state records nothing', async () => {
  const b = bench();
  for (let i = 0; i < 5; i += 1) await b.round();
  assert.deepEqual(b.events, []);
  assert.equal(b.report().state, 'ok');
  assert.equal(b.asked[0]!.server, '10.44.0.1');
  assert.match(b.asked[0]!.host, /^wf-n1\.probe\.example$/);
});

test('every query asks a name no earlier query asked', async () => {
  const b = bench();
  for (let i = 0; i < 6; i += 1) await b.round();
  assert.equal(new Set(b.asked.map((entry) => entry.host)).size, 6);
});

test('one unanswered query is noise', async () => {
  const b = bench();
  await b.round();
  b.state.answered = false;
  b.state.detail = 'ETIMEOUT';
  await b.round();
  b.state.answered = true;
  await b.round();
  assert.deepEqual(b.events, []);
  assert.equal(b.report().state, 'ok');
});

test('a run of unanswered queries is recorded once, reads as failing, and its end says how long it lasted', async () => {
  const b = bench();
  await b.round();
  b.state.answered = false;
  b.state.detail = 'ETIMEOUT';
  for (let i = 0; i < MISSES_TO_CALL_SILENT + 10; i += 1) await b.round();
  assert.deepEqual(
    b.events.map((event) => event.kind),
    ['resolver.silent'],
  );
  assert.equal(b.events[0]!.level, 'warn');
  assert.match(b.events[0]!.summary, /ETIMEOUT/);
  assert.equal((b.events[0]!.detail as { path: string }).path, 'wf-selector > group > member-1');
  assert.equal(b.report().state, 'failing');

  b.state.answered = true;
  await b.round();
  assert.deepEqual(
    b.events.map((event) => event.kind),
    ['resolver.silent', 'resolver.answering'],
  );
  // Counted from the first unanswered query, not from the one that crossed the threshold.
  const expected = ((MISSES_TO_CALL_SILENT + 10) * NAME_WATCH_CHECK_MS) / 1_000;
  assert.equal((b.events[1]!.detail as { silentSeconds: number }).silentSeconds, expected);
  assert.equal(b.report().state, 'ok');
});

test('a refusal or a server failure is not an answer', async () => {
  for (const detail of ['ESERVFAIL', 'EREFUSED', 'ECONNREFUSED']) {
    const b = bench();
    b.state.answered = false;
    b.state.detail = detail;
    for (let i = 0; i < MISSES_TO_CALL_SILENT; i += 1) await b.round();
    assert.equal(b.events.length, 1, detail);
    assert.match(b.events[0]!.summary, new RegExp(detail));
  }
});

test('nothing is asked, and nothing counted, while an apply runs', async () => {
  const b = bench();
  b.state.answered = false;
  b.state.applying = true;
  for (let i = 0; i < 6; i += 1) await b.round();
  assert.deepEqual(b.asked, []);
  assert.deepEqual(b.events, []);
  // The misses before an apply do not add to the ones after it.
  b.state.applying = false;
  await b.round();
  b.state.applying = true;
  await b.round();
  b.state.applying = false;
  await b.round();
  assert.deepEqual(b.events, []);
});

test('a device that serves no local network, or a profile with no probe host, is not a failure', async () => {
  for (const options of [{ resolver: null }, { zone: null }]) {
    const b = bench(options);
    b.state.answered = false;
    for (let i = 0; i < 4; i += 1) await b.round();
    assert.deepEqual(b.asked, []);
    assert.deepEqual(b.events, []);
    assert.equal(b.report().state, 'ok');
  }
});

test('the zone is the first probe endpoint that names a host', () => {
  assert.equal(probeZone(['http://cp.cloudflare.com/generate_204', 'http://other.example/']), 'cp.cloudflare.com');
  assert.equal(probeZone(['http://192.0.2.1/', 'https://named.example/x']), 'named.example');
  assert.equal(probeZone(['http://[2001:db8::1]/']), null);
  assert.equal(probeZone(['not a url']), null);
  assert.equal(probeZone([]), null);
});
