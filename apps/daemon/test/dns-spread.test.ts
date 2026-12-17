/**
 * The resolver spread (`core/dns-spread.ts`).
 *
 * The incident it answers (bench board, 2026-12-17): one server of two stopped for seconds at a time,
 * and both tunnelled resolvers went through it. These tests hold it to what it promises: the second
 * resolver sits on a member beside the egress's that names another server and answered the watchdog,
 * it stays there while that holds, and with no such member it shares the egress's path as before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createObserverRegistry } from '../src/core/observers.ts';
import { spreadResolvers } from '../src/core/dns-spread.ts';
import type { ProxyEntry } from '../src/platform/core-api.ts';

const SERVERS = new Map([
  ['pl-a', '192.0.2.1'],
  ['pl-a2', '192.0.2.1'],
  ['pl-b', '192.0.2.2'],
  ['de-b', '192.0.2.2'],
]);

function bench(options: { withPath?: boolean } = {}) {
  const events: { kind: string; summary: string; detail?: unknown }[] = [];
  const selected: { selector: string; member: string }[] = [];
  const state = {
    egress: 'pl-a',
    spread: 'wf-selector',
    answers: new Map<string, boolean>([['pl-a', true], ['pl-a2', true], ['pl-b', true], ['de-b', true]]),
    applying: false,
    selectFails: false,
  };
  const proxies = (): ProxyEntry[] => [
    { name: 'wf-selector', type: 'Selector', now: 'main', all: ['main', 'block'] },
    { name: 'main', type: 'Selector', now: 'auto', all: ['auto', 'de-b', 'block'] },
    // The feed's alternatives for one purpose; `de-b` is beside them only one level up.
    { name: 'auto', type: 'URLTest', now: state.egress, all: ['pl-a', 'pl-a2', 'pl-b'] },
    ...(options.withPath === false
      ? []
      : [{ name: 'wf-dns-also', type: 'Selector', now: state.spread, all: ['wf-selector', 'pl-a', 'pl-a2', 'pl-b', 'de-b'] }]),
    ...[...SERVERS.keys()].map((name) => ({ name, type: 'Hysteria2', now: null, all: null })),
  ];
  const watch = spreadResolvers({
    observers: createObserverRegistry({ monotonicMs: () => 0 }),
    core: {
      proxies: async () => proxies(),
      select: async (selector, member) => {
        if (state.selectFails) return { ok: false, message: 'refused' };
        selected.push({ selector, member });
        state.spread = member;
        return { ok: true, message: '' };
      },
    },
    servers: () => SERVERS,
    answers: (id) => state.answers.get(id) ?? null,
    applying: () => state.applying,
    record: (event) => events.push(event),
    start: false,
  });
  return { watch, state, events, selected };
}

test('the second resolver moves to a member beside the egress that names another server', async () => {
  const b = bench();
  await b.watch.check();
  assert.deepEqual(b.selected, [{ selector: 'wf-dns-also', member: 'pl-b' }]);
  assert.equal(b.events.length, 1);
  assert.equal(b.events[0]!.kind, 'resolver.path-moved');
});

test('a choice that still qualifies is kept, and nothing is recorded twice', async () => {
  const b = bench();
  await b.watch.check();
  await b.watch.check();
  await b.watch.check();
  assert.equal(b.selected.length, 1);
  assert.equal(b.events.length, 1);
});

test('when the egress moves onto the server the resolver is on, the resolver moves off it', async () => {
  const b = bench();
  await b.watch.check();
  b.state.egress = 'pl-b';
  await b.watch.check();
  assert.deepEqual(b.selected.at(-1), { selector: 'wf-dns-also', member: 'pl-a' });
});

test('a member on the same server is no spread, and one that did not answer is not chosen', async () => {
  const b = bench();
  b.state.answers.set('pl-b', false);
  await b.watch.check();
  // `pl-a2` shares the egress's server; `de-b` is not one of the alternatives beside it.
  assert.deepEqual(b.selected, []);
  assert.deepEqual(b.events, []);
});

test('a member the watchdog has not measured yet is not chosen', async () => {
  const b = bench();
  b.state.answers.delete('pl-b');
  await b.watch.check();
  assert.deepEqual(b.selected, []);
});

test('when the chosen member stops answering the resolver shares the egress path again', async () => {
  const b = bench();
  await b.watch.check();
  b.state.answers.set('pl-b', false);
  await b.watch.check();
  assert.deepEqual(b.selected.at(-1), { selector: 'wf-dns-also', member: 'wf-selector' });
  assert.equal(b.events.length, 2);
});

test('nothing is touched while an apply runs, or when the core has no such path', async () => {
  const applying = bench();
  applying.state.applying = true;
  await applying.watch.check();
  assert.deepEqual(applying.selected, []);

  const without = bench({ withPath: false });
  await without.watch.check();
  assert.deepEqual(without.selected, []);
});

test('a move the core refuses is not recorded as made', async () => {
  const b = bench();
  b.state.selectFails = true;
  await b.watch.check();
  assert.equal(b.events.length, 0);
});
