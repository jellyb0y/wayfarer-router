/**
 * The member stall watch (`core/stall-watch.ts`).
 *
 * The incident it answers (bench board, 2026-11-14): the server of the member carrying everything stopped
 * sending for 83 s, the feed's `urltest` took 34 s to notice, and what was already open stayed on the
 * silent member. These tests hold the watch to its promises: silence means something only while several
 * connections send; it never chooses a member, only asks the core to test one; it closes connections only
 * when the core's own test failed **and** the core moved; and a member that answers a new request is
 * recorded and left alone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createObserverRegistry } from '../src/core/observers.ts';
import { STALL_CHECK_MS, STALL_MIN_SENDERS, STALL_REST_MS, STALL_SILENT_MS, watchForStalls } from '../src/core/stall-watch.ts';

interface Conn {
  id: string;
  member: string;
  download: number;
  upload: number;
  network?: string;
  destination?: string;
}

function bench(options: { testAnswers?: number | null; movesTo?: string | null; applying?: boolean } = {}) {
  const events: { kind: string; summary: string; detail?: unknown }[] = [];
  const tested: string[] = [];
  const closed: { selector: string; keep: string }[] = [];
  const state = {
    clock: 0,
    conns: [] as Conn[],
    now: 'm1',
    testAnswers: options.testAnswers === undefined ? null : options.testAnswers,
    movesTo: options.movesTo === undefined ? 'm2' : options.movesTo,
    applying: options.applying ?? false,
    readable: true,
  };
  const watch = watchForStalls({
    observers: createObserverRegistry({ monotonicMs: () => state.clock }),
    core: {
      connections: async () =>
        state.readable
          ? state.conns.map((conn) => ({
              id: conn.id,
              chains: [conn.member, 'auto', 'group', 'wf-selector'],
              download: conn.download,
              upload: conn.upload,
              ...(conn.network === undefined ? {} : { network: conn.network }),
              ...(conn.destination === undefined ? {} : { destination: conn.destination }),
            }))
          : null,
      proxies: async () => [
        { name: 'auto', type: 'URLTest', now: state.now, all: ['m1', 'm2'] },
        { name: 'group', type: 'Selector', now: 'auto', all: ['auto'] },
      ],
      delay: async (outbound) => {
        tested.push(outbound);
        // What the core does on a failed test: the urltest holding the member re-chooses at once.
        if (state.testAnswers === null && state.movesTo !== null) state.now = state.movesTo;
        return state.testAnswers;
      },
      closeThrough: async (selector, keep) => {
        closed.push({ selector, keep });
        return state.conns.filter((conn) => conn.member !== keep).length;
      },
    },
    testUrl: () => 'https://probe.example/204',
    applying: () => state.applying,
    record: (event) => events.push(event),
    now: () => state.clock,
    start: false,
  });
  /** One look, then a second passes in which the named connections send and the named ones receive. */
  const tick = async (activity: { send?: string[]; receive?: string[] } = {}): Promise<void> => {
    await watch.check();
    state.clock += STALL_CHECK_MS;
    for (const conn of state.conns) {
      if (activity.send?.includes(conn.id)) conn.upload += 500;
      if (activity.receive?.includes(conn.id)) conn.download += 4_000;
    }
  };
  const open = (member: string, count: number, prefix = member, download = 1_000): string[] => {
    const ids = Array.from({ length: count }, (_, index) => `${prefix}-${String(index)}`);
    for (const id of ids) state.conns.push({ id, member, download, upload: 300 });
    return ids;
  };
  return { watch, state, events, tested, closed, tick, open };
}

const SILENT_TICKS = STALL_SILENT_MS / STALL_CHECK_MS + 2;

test('a member that answers what it is sent is never tested', async () => {
  const b = bench();
  const ids = b.open('m1', 10);
  for (let i = 0; i < 30; i += 1) await b.tick({ send: ids, receive: [ids[i % ids.length]!] });
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
});

test('silence with nobody sending is an idle member, not a stall', async () => {
  // Measured on the bench board, 2026-12-10: three idle connections, nothing received for 27 s, nothing wrong.
  const b = bench();
  b.open('m1', 3);
  for (let i = 0; i < 40; i += 1) await b.tick();
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
});

test('one connection that sends and receives nothing is an upload, not a stall', async () => {
  const b = bench();
  const ids = b.open('m1', 6);
  for (let i = 0; i < 40; i += 1) await b.tick({ send: [ids[0]!] });
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
  assert.ok(STALL_MIN_SENDERS > 1);
});

test('several connections sending into silence: the core is asked to test the member, it moves, and what was left behind is closed', async () => {
  const b = bench({ testAnswers: null, movesTo: 'm2' });
  const ids = b.open('m1', 8);
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, ['m1'], 'tested once, and only the silent member');
  assert.deepEqual(b.closed, [{ selector: 'auto', keep: 'm2' }]);
  assert.deepEqual(
    b.events.map((event) => event.kind),
    ['egress.stall-moved'],
  );
  assert.match(b.events[0]!.summary, /connections to 8 destinations through m1 sent and none received anything for \d+ s/);
  assert.match(b.events[0]!.summary, /auto is on m2, 8 connections left behind were closed/);
});

test('the test fails and the core stays: nothing is closed, and it is not asked again every second', async () => {
  const b = bench({ testAnswers: null, movesTo: null });
  const ids = b.open('m1', 5);
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS + 10; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, ['m1']);
  assert.deepEqual(b.closed, []);
  assert.deepEqual(
    b.events.map((event) => event.kind),
    ['egress.stalled'],
  );
  // And again once it has rested, because it is still silent and still being sent to.
  for (let i = 0; i < STALL_REST_MS / STALL_CHECK_MS; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, ['m1', 'm1']);
});

test('a member that answers a new request is left alone, and recorded only when the silence lasts through two judgments', async () => {
  // 2026-11-13 15:36 on the bench board: ~40 connections received nothing for about a minute while a test
  // answered in 261 ms. And 2026-12-11 15:35:47: 9 s of the same on a member just chosen, and nothing wrong.
  const b = bench({ testAnswers: 261 });
  const ids = b.open('m1', 6);
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, ['m1']);
  assert.equal(b.events.length, 0, 'once is what a quiet member looks like');
  for (let i = 0; i < STALL_REST_MS / STALL_CHECK_MS + 2; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, ['m1', 'm1']);
  assert.deepEqual(b.closed, []);
  assert.equal(b.state.now, 'm1');
  assert.deepEqual(
    b.events.map((event) => event.kind),
    ['egress.one-way'],
  );
  assert.match(b.events[0]!.summary, /answered in 261 ms; nothing was moved or closed/);
  // And not a third time, a fourth: one record for one silence.
  for (let i = 0; i < 2 * (STALL_REST_MS / STALL_CHECK_MS) + 4; i += 1) await b.tick({ send: ids });
  assert.equal(b.events.length, 1);
});

test('anything arriving between two judgments means there was no one-way silence to record', async () => {
  const b = bench({ testAnswers: 261 });
  const ids = b.open('m1', 6);
  await b.tick({ send: ids, receive: ids });
  for (let round = 0; round < 3; round += 1) {
    // Short of the rest, so that each round holds one judgment and the arrival falls before the next.
    for (let i = 0; i < STALL_REST_MS / STALL_CHECK_MS - 2; i += 1) await b.tick({ send: ids });
    await b.tick({ send: ids, receive: [ids[0]!] });
  }
  assert.ok(b.tested.length >= 2);
  assert.deepEqual(b.events, []);
});

test('a member no urltest group is on is not tested: choosing among those is not this watch’s', async () => {
  const b = bench();
  const ids = b.open('direct', 6);
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
});

test('one connection receiving anything resets the silence for the whole member', async () => {
  const b = bench();
  const ids = b.open('m1', 6);
  await b.tick({ send: ids, receive: ids });
  for (let round = 0; round < 6; round += 1) {
    for (let i = 0; i < SILENT_TICKS - 3; i += 1) await b.tick({ send: ids });
    await b.tick({ send: ids, receive: [ids[5]!] });
  }
  assert.deepEqual(b.tested, []);
});

test('new connections opened into a silent member count as senders', async () => {
  // What a stall looks like from a phone: every retry is a new connection that sends its first bytes and waits.
  const b = bench({ testAnswers: null, movesTo: 'm2' });
  const old = b.open('m1', 2);
  await b.tick({ send: old, receive: old });
  for (let i = 0; i < SILENT_TICKS; i += 1) {
    b.open('m1', 1, `retry${String(i)}`, 0);
    await b.tick();
  }
  assert.deepEqual(b.tested, ['m1']);
  assert.equal(b.events[0]!.kind, 'egress.stall-moved');
});

test('nothing is judged while an apply runs, and the clocks start again after it', async () => {
  const b = bench({ applying: true });
  const ids = b.open('m1', 6);
  for (let i = 0; i < SILENT_TICKS + 5; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, []);
  b.state.applying = false;
  await b.tick({ send: ids });
  await b.tick({ send: ids });
  assert.deepEqual(b.tested, [], 'the silence before the apply ended is not counted');
});

test('a connection list that cannot be read decides nothing', async () => {
  const b = bench();
  const ids = b.open('m1', 6);
  await b.tick({ send: ids, receive: ids });
  b.state.readable = false;
  for (let i = 0; i < SILENT_TICKS + 5; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
});

test('UDP flows that send and are never answered are not senders', async () => {
  // Bench board, 2026-12-11 11:14:18: three such flows for 5 s through a member that answered a request in 210 ms.
  const b = bench({ testAnswers: 210 });
  const ids = b.open('m1', 6);
  for (const conn of b.state.conns) conn.network = 'udp';
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS + 5; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
});

test('TCP connections sending into silence are judged whatever UDP does beside them', async () => {
  const b = bench({ testAnswers: null, movesTo: 'm2' });
  const tcp = b.open('m1', 4, 'tcp');
  const udp = b.open('m1', 4, 'udp');
  for (const conn of b.state.conns) conn.network = conn.id.startsWith('udp') ? 'udp' : 'tcp';
  await b.tick({ send: [...tcp, ...udp], receive: tcp });
  for (let i = 0; i < SILENT_TICKS; i += 1) await b.tick({ send: [...tcp, ...udp] });
  assert.deepEqual(b.tested, ['m1']);
  assert.match(b.events[0]!.summary, /^connections to 4 destinations through m1 sent/);
});

test('many connections to one destination that does not answer are that destination’s fault, not the member’s', async () => {
  // Bench board, 2026-12-11 13:32:40: four health probes of a server that has not answered for weeks,
  // dialled through this member, which a request then crossed in 217 ms.
  const b = bench({ testAnswers: 217 });
  const ids = b.open('m1', 6);
  for (const conn of b.state.conns) conn.destination = '192.0.2.10:51060';
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS + 5; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, []);
  assert.deepEqual(b.events, []);
});

test('connections to several destinations sending into silence are judged', async () => {
  const b = bench({ testAnswers: null, movesTo: 'm2' });
  const ids = b.open('m1', 6);
  b.state.conns.forEach((conn, index) => {
    conn.destination = `host${String(index % 3)}.example:443`;
  });
  await b.tick({ send: ids, receive: ids });
  for (let i = 0; i < SILENT_TICKS; i += 1) await b.tick({ send: ids });
  assert.deepEqual(b.tested, ['m1']);
  assert.match(b.events[0]!.summary, /^connections to 3 destinations through m1 sent/);
});
