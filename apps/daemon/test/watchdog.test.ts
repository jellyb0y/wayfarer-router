/**
 * The watchdog loop: what it records, what it refuses to decide, and where it reads the truth from.
 *
 * Since schema 9 the harness is one group, `g`, whose members are the tunnels the test gives delays for,
 * and which is the egress: the main selector holds `g` and the fallback, and `g`'s own selector holds its
 * members and `block`. `selected` is what the watchdog set `g` to; `mainSelected` what it set the main one to.
 */

import { strict as assert } from 'node:assert';
import test from 'node:test';
import { createWatchdog, type WatchdogPolicy } from '../src/core/watchdog.ts';
import type { CoreApi } from '../src/platform/core-api.ts';

const POLICY: WatchdogPolicy = {
  sticky: true,
  onAllDown: 'block',
  probes: {
    count: 4,
    failStreak: 2,
    maxLatencyMs: 500,
    maxJitterMs: 250,
    maxLossPercent: 34,
    endpoints: ['http://one.invalid/204', 'http://two.invalid/204'],
    // Generous, so the existing tests measure decisions rather than the round budget. The budget has its
    // own test below, which sets it deliberately low.
    intervalSeconds: 3600,
  },
};

function harness(options: {
  available?: boolean;
  delays: Record<string, (number | null)[]>;
  now?: string | null;
  selectOk?: boolean;
  policy?: Partial<WatchdogPolicy>;
  /** Makes each probe take real time, so the round budget can be exercised. */
  probeCostMs?: number;
  /** The member a person chose for `g`. */
  preferred?: string;
}) {
  const closed: { selector: string; keep: string }[] = [];
  const events: { kind: string; summary: string }[] = [];
  const selected: string[] = [];
  const mainSelected: string[] = [];
  let main = 'g';
  const members = Object.keys(options.delays);
  const asked: { outbound: string; url: string }[] = [];
  const cursor: Record<string, number> = {};
  let now = options.now ?? null;

  const core: CoreApi = {
    available: async () => options.available !== false,
    proxies: async () => [
      { name: 'g', type: 'Selector', now, all: [...members, 'block'] },
      { name: 'wf-selector', type: 'Selector', now: main, all: ['g', 'block'] },
    ],
    delay: async (outbound, url) => {
      asked.push({ outbound, url });
      if (options.probeCostMs) await new Promise((resolve) => setTimeout(resolve, options.probeCostMs));
      const series = options.delays[outbound] ?? [];
      const index = cursor[outbound] ?? 0;
      cursor[outbound] = index + 1;
      /*
       * Bounds-checked rather than `??`-chained, because a deliberate `null` in the series means "this
       * probe was lost" and `??` treats it as "past the end" — so a series beginning with four nulls
       * silently returned the last element instead, and the round that was supposed to fail passed. A
       * test double that cannot express a lost probe cannot test a watchdog.
       */
      if (index < series.length) return series[index]!;
      return series.length === 0 ? null : series[series.length - 1]!;
    },
    select: async (selector, member) => {
      if (options.selectOk === false) return { ok: false, message: '500: no' };
      if (selector === 'wf-selector') {
        mainSelected.push(member);
        main = member;
      } else {
        selected.push(member);
        now = member;
      }
      return { ok: true, message: `selected ${member}` };
    },
    closeThrough: async (selector, keep) => {
      closed.push({ selector, keep });
      return 3;
    },
  };

  const watchdog = createWatchdog({
    core,
    selector: 'wf-selector',
    selections: async () => ({ groups: [{ id: 'g', members, preferred: options.preferred ?? null }], egress: { kind: 'group', id: 'g' } }),
    guards: async () => [],
    policy: () => ({ ...POLICY, ...options.policy }),
    record: (event) => events.push({ kind: event.kind, summary: event.summary }),
    log: () => {},
  });

  return { watchdog, events, selected, mainSelected, asked, closed };
}

test('a core that is not answering decides nothing at all', async () => {
  /*
   * "I cannot measure" is not "everything is broken". Acting on a failed loopback request would switch the
   * selector, or fall back to blocking, on the one input that says nothing about any tunnel.
   */
  const { watchdog, events, selected } = harness({ available: false, delays: { a: [10] } });
  const outcome = await watchdog.runOnce();
  assert.equal(outcome.health, null, 'null, not an empty list: they mean different things');
  assert.equal(outcome.changed, false);
  assert.deepEqual(selected, []);
  assert.deepEqual(events, []);
});

test('each tunnel is probed through itself, never through the selector', async () => {
  const { watchdog, asked } = harness({ delays: { a: [10, 12, 11, 13], b: [90, 92, 91, 93] }, now: 'a' });
  await watchdog.runOnce();
  // The selector answers for whatever it currently points at, so probing it measures the current choice
  // and calls it the health of the group.
  assert.equal(asked.some((call) => call.outbound === 'wf-selector' || call.outbound === 'g'), false);
  assert.deepEqual([...new Set(asked.map((call) => call.outbound))], ['a', 'b']);
});

test('the endpoints are rotated, so one unreachable endpoint is not the whole verdict', async () => {
  const { watchdog, asked } = harness({ delays: { a: [10, 12, 11, 13] }, now: 'a' });
  await watchdog.runOnce();
  const urls = asked.filter((call) => call.outbound === 'a').map((call) => call.url);
  assert.deepEqual(urls, [
    'http://one.invalid/204',
    'http://two.invalid/204',
    'http://one.invalid/204',
    'http://two.invalid/204',
  ]);
});

test('a steady round records nothing, because the ring is the only record of a bad boot', async () => {
  const { watchdog, events } = harness({ delays: { a: [10, 11, 12, 13] }, now: 'a' });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(events, [], 'a watchdog that logged every round would push out the entries that matter');
});

test('a switch is recorded with everything the decision saw', async () => {
  // `a` works, then stops answering; `b` is fine. Two failing rounds are needed before the switch.
  const { watchdog, events, selected } = harness({
    delays: { a: [10, 11, 12, 10, null, null, null, null, null], b: [40, 41, 42, 43] },
    now: 'a',
  });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(selected, [], 'one bad round is a bad sample');
  await watchdog.runOnce();
  assert.deepEqual(selected, ['b']);
  assert.ok(events.some((event) => event.kind === 'health.degraded'));
  const switched = events.find((event) => event.kind === 'health.switched');
  assert.ok(switched, 'the ring must answer "why did it do that" without a re-run');
  assert.match(switched.summary, /group g moved from a to b/);
});

test('recovery is recorded as a transition, not on every healthy round', async () => {
  const delays: Record<string, (number | null)[]> = { a: [null, null, null, null, 20, 21, 22, 23, 20, 21, 22, 23] };
  const { watchdog, events } = harness({ delays, now: 'a' });
  await watchdog.runOnce(); // fails
  await watchdog.runOnce(); // recovers
  await watchdog.runOnce(); // still healthy
  const kinds = events.map((event) => event.kind);
  assert.deepEqual(kinds.filter((kind) => kind === 'health.recovered').length, 1);
});

test('a failed switch is recorded as a failure and the selection is not claimed', async () => {
  const { watchdog, events } = harness({
    delays: { a: [null], b: [40, 41, 42, 43] },
    now: 'a',
    selectOk: false,
  });
  await watchdog.runOnce();
  const outcome = await watchdog.runOnce();
  assert.equal(outcome.groups?.[0]?.changed, false);
  assert.equal(outcome.groups?.[0]?.selected, 'a', 'the selection is what the core says it is, not what we asked for');
  assert.ok(events.some((event) => event.kind === 'health.switch-failed'));
});

test('the current selection is read from the core, so a hand-made change is respected', async () => {
  // An operator pointed the group at `b` themselves. `b` is healthy, so stickiness keeps it — even
  // though `a` measures faster.
  const { watchdog, selected } = harness({
    delays: { a: [10, 11, 12, 13], b: [80, 81, 82, 83] },
    now: 'b',
  });
  await watchdog.runOnce();
  assert.deepEqual(selected, [], 'a watchdog trusting its own memory would have fought the operator');
});

test('nothing healthy: the group goes to block and the main selector to the profile fallback', async () => {
  const { watchdog, selected, mainSelected } = harness({
    delays: { a: [null], b: [null] },
    now: 'a',
  });
  await watchdog.runOnce();
  assert.deepEqual(mainSelected, [], 'one bad round is a bad sample for the egress too');
  await watchdog.runOnce();
  assert.deepEqual(selected, ['block']);
  assert.deepEqual(mainSelected, ['block']);
});

test('when the current member dies, the healthiest of the rest is chosen — there is no order to follow', async () => {
  const { watchdog, selected } = harness({
    delays: { a: [null], b: [300, 310, 305, 300], c: [20, 21, 22, 20] },
    now: 'a',
  });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(selected, ['c']);
});

test('a member never seen healthy is not held by stickiness: the first round moves off it', async () => {
  // A core starts a group on its first member, and a feed's first member can be one that never answers.
  const { watchdog, selected } = harness({ delays: { dead: [null], good: [30, 31, 32, 30] }, now: 'dead' });
  await watchdog.runOnce();
  assert.deepEqual(selected, ['good']);
});

test('a member that has worked is held for its fail streak, as before', async () => {
  const delays: Record<string, (number | null)[]> = { a: [20, 21, 22, 20, null, null, null, null], b: [30, 31, 32, 30] };
  const { watchdog, selected } = harness({ delays, now: 'a' });
  await watchdog.runOnce(); // a healthy
  await watchdog.runOnce(); // a fails once: held
  assert.deepEqual(selected, []);
});

test('a chosen member is taken and held although it fails on jitter (2026-11-02: Poland over Germany)', async () => {
  const jittery = [20, 900, 30, 880];
  const { watchdog, selected } = harness({ delays: { de: [10, 11, 12, 10], pl: jittery }, now: 'de', preferred: 'pl' });
  await watchdog.runOnce();
  assert.deepEqual(selected, ['pl']);
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(selected, ['pl'], 'a member that answers is not left for answering unevenly');
});

test('a chosen member that answers nothing for its fail streak is left, and returned to when it answers', async () => {
  const good = [20, 21, 22, 20];
  const silent = [null, null, null, null];
  const delays = { pl: [...good, ...silent, ...silent, ...good], de: [30, 31, 32, 30] };
  const { watchdog, selected } = harness({ delays, now: 'pl', preferred: 'pl' });
  await watchdog.runOnce(); // answers: held
  await watchdog.runOnce(); // silent once: held
  assert.deepEqual(selected, []);
  await watchdog.runOnce(); // silent twice: let go
  assert.deepEqual(selected, ['de']);
  await watchdog.runOnce(); // answers again: back
  assert.deepEqual(selected, ['de', 'pl']);
});

test('a move to the chosen member takes the open connections with it, and no other move does (2026-11-03)', async () => {
  const chosen = harness({ delays: { de: [10, 11, 12, 10], pl: [40, 41, 42, 40] }, now: 'de', preferred: 'pl' });
  await chosen.watchdog.runOnce();
  assert.deepEqual(chosen.closed, [{ selector: 'g', keep: 'pl' }]);
  assert.ok(chosen.events.some((event) => event.kind === 'health.connections-moved'));
  await chosen.watchdog.runOnce();
  assert.equal(chosen.closed.length, 1, 'holding the chosen member closes nothing');

  const own = harness({ delays: { dead: [null], good: [30, 31, 32, 30] }, now: 'dead' });
  await own.watchdog.runOnce();
  assert.deepEqual(own.selected, ['good']);
  assert.deepEqual(own.closed, [], 'the watchdog\'s own move leaves connections to the sticky policy');
});

test('a choice naming no member of the group is no choice', async () => {
  const { watchdog, selected } = harness({ delays: { a: [null], b: [30, 31, 32, 30] }, now: 'a', preferred: 'gone' });
  await watchdog.runOnce();
  assert.deepEqual(selected, ['b']);
});

/*
 * 2026-11-19, bench board: `claude-1` answers nothing, `claude-2` carries traffic outside its jitter limit
 * ("jitter 418ms over 250ms"). The group flipped `claude-2 → block → claude-2` 23 times in 79 minutes and
 * clients were reset by the core's `block` outbound. One jittery round here: median 490, deviation 427.5.
 */
const JITTERY_ROUND = [60, 80, 900, 950];
const rounds = (round: (number | null)[], count: number): (number | null)[] => Array.from({ length: count }, () => round).flat();

test('a jittery member that answers is chosen and held, not traded for block (2026-11-19)', async () => {
  const { watchdog, selected, mainSelected, events } = harness({
    delays: { 'claude-1': [null], 'claude-2': rounds(JITTERY_ROUND, 8) },
    // A core starts the group on its first member, which here is the silent one.
    now: 'claude-1',
  });
  for (let round = 0; round < 8; round += 1) await watchdog.runOnce();
  assert.deepEqual(selected, ['claude-2'], 'one move, off the silent member, and none after');
  assert.deepEqual(mainSelected, [], 'the egress is not sent to the fallback past a group that answers');
  const switched = events.find((event) => event.kind === 'health.switched');
  assert.match(switched?.summary ?? '', /chose claude-2, which still answers \(jitter 428ms over 250ms\)/);
});

test('a jittery member that answers takes the group back from block at once', async () => {
  const { watchdog, selected } = harness({ delays: { 'claude-1': [null], 'claude-2': rounds(JITTERY_ROUND, 4) }, now: 'block' });
  await watchdog.runOnce();
  assert.deepEqual(selected, ['claude-2']);
});

test('the last resort gives way to a member that turns healthy', async () => {
  const delays = { a: rounds(JITTERY_ROUND, 6), b: [...rounds([null], 8), ...rounds([30, 31, 32, 30], 4)] };
  const { watchdog, selected } = harness({ delays, now: 'a' });
  await watchdog.runOnce(); // a answers, b silent: a is held
  await watchdog.runOnce();
  assert.deepEqual(selected, []);
  await watchdog.runOnce(); // b healthy
  assert.deepEqual(selected, ['b']);
});

test('the last resort is held through one silent round and let go after its streak', async () => {
  const delays = { a: [...JITTERY_ROUND, null], b: [null] };
  const { watchdog, selected, mainSelected } = harness({ delays, now: 'a' });
  await watchdog.runOnce(); // a answers outside its limits: held
  await watchdog.runOnce(); // a silent once: held
  assert.deepEqual(selected, []);
  assert.deepEqual(mainSelected, []);
  await watchdog.runOnce(); // a silent twice: nothing answers
  assert.deepEqual(selected, ['block']);
  assert.deepEqual(mainSelected, ['block']);
});

test('a group whose members only ever answered nothing still goes to block', async () => {
  const { watchdog, selected } = harness({ delays: { 'claude-1': [null], 'claude-2': [null] }, now: 'claude-1' });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(selected, ['block']);
});

test('a group that recovers takes the egress back from the fallback', async () => {
  const delays: Record<string, (number | null)[]> = { a: [null, null, null, null, null, null, null, null, 20, 21, 22, 20] };
  const { watchdog, mainSelected } = harness({ delays, now: 'a' });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(mainSelected, ['block']);
  await watchdog.runOnce();
  assert.deepEqual(mainSelected, ['block', 'g']);
});

test('a round that throws does not stop the loop', async () => {
  const core = {
    available: async () => true,
    proxies: async () => {
      throw new Error('the core went away mid-round');
    },
    delay: async () => 10,
    select: async () => ({ ok: true, message: '' }),
  } as unknown as CoreApi;
  const logged: string[] = [];
  const watchdog = createWatchdog({
    core,
    selector: 'wf-selector',
    selections: async () => ({ groups: [{ id: 'g', members: ['a'] }], egress: { kind: 'group', id: 'g' } }),
    guards: async () => [],
    policy: () => POLICY,
    record: () => {},
    log: (_level, _fields, message) => logged.push(message),
  });

  // `runOnce` propagates, and `start` is the layer that must survive it: a watchdog that dies on one bad
  // round leaves a device with no failover and no sign that it has none.
  await assert.rejects(() => watchdog.runOnce());
  const handle = watchdog.start(5);
  await new Promise((resolve) => setTimeout(resolve, 50));
  handle.stop();
  assert.ok(logged.some((message) => message.includes('the watchdog continues')));
});

test('the fallback the watchdog selects is a member of the generated selector', async () => {
  const { generateCoreConfig } = await import('../src/core/generate/core-config.ts');
  const { emptyProfile } = await import('@wayfarer/schemas');

  const build = (onAllDown: 'block' | 'direct', tunnels: unknown[], egress?: string) => {
    const base = emptyProfile({ name: 'Bench' }) as unknown as Record<string, unknown>;
    const policy = { ...(base['policy'] as Record<string, unknown>), onAllDown, ...(egress === undefined ? {} : { egress }) };
    const config = generateCoreConfig({
      profile: { ...base, policy, tunnels } as never,
      interfaces: { accessPoint: 'wlx0', uplinks: new Map() },
      emitted: new Map(
        tunnels.map((tunnel) => [
          (tunnel as { id: string }).id,
          { target: 'outbounds', object: { type: 'socks', tag: (tunnel as { id: string }).id, server: '127.0.0.1' } },
        ]),
      ) as never,
      tunnelDns: new Map(),
      uplinkNetworks: [],
    });
    const outbounds = config['outbounds'] as { type?: string; tag?: string; outbounds?: string[] }[];
    return outbounds.find((entry) => entry.tag === 'wf-selector')!.outbounds ?? [];
  };

  const tunnels = [{ id: 'a', name: 'A', enabled: true, protocol: 'vless', config: {} }];

  /*
   * A selector can only be set to one of its own members, and the watchdog points it at the fallback when
   * the egress has nothing healthy. Listing the fallback only when there was nothing else made it
   * unreachable in exactly the situation it exists for — measured on the bench board as
   * `could not point the selector at block: 400 {"message":"Selector update error: not found"}`.
   */
  assert.deepEqual(build('block', tunnels, 'a'), ['a', 'block']);
  assert.deepEqual(build('direct', tunnels, 'a'), ['a', 'direct']);
  // Last, so it is never chosen as the default.
  assert.equal(build('block', tunnels, 'a').at(-1), 'block');
  // With no egress it is the one member, so routing rules naming the selector still work.
  assert.deepEqual(build('block', tunnels), ['block']);
  assert.deepEqual(build('block', []), ['block']);
});

test('a round that cannot finish inside its interval stops and leaves the rest unknown', async () => {
  /*
   * Probes stay sequential, deliberately: every probe leaves through the same uplink, so probing in
   * parallel inflates the latency and jitter the probes are measuring — and with a 500 ms median and a
   * 250 ms mean deviation as the thresholds, the measurement would start failing tunnels because of the
   * measurement.
   *
   * So the round is bounded instead. What is not measured is left **absent from `health`** rather than
   * recorded as failing: absent data may not drive a decision, the same rule the core-unavailable branch
   * and the confirmation window already follow. A slow round degrades coverage visibly instead of
   * stretching the cadence silently.
   */
  const { watchdog, events } = harness({
    delays: { a: [100], b: [100], c: [100] },
    now: 'a',
    // One second of budget, and each probe is made to cost more than that.
    policy: { probes: { ...POLICY.probes, intervalSeconds: 1, count: 1 } },
    probeCostMs: 1100,
  });

  const outcome = await watchdog.runOnce();

  assert.deepEqual(
    outcome.health?.map((entry) => entry.tunnelId),
    ['a'],
    'only the candidate that was actually measured appears in health',
  );

  const incomplete = events.find((event) => event.kind === 'health.round-incomplete');
  assert.ok(incomplete, 'the operator is told which candidates went unmeasured');
  assert.match(incomplete.summary, /left unknown/);
  assert.match(incomplete.summary, /\bb, c\b/);
});

test('an unmeasured candidate does not advance or clear a fail streak', async () => {
  // Incrementing would push an unmeasured tunnel towards being switched away from; clearing would forgive
  // real failures. Neither is evidence, so the streak is left exactly as it was.
  const { watchdog, events } = harness({
    delays: { a: [null], b: [100] },
    now: 'a',
    policy: { probes: { ...POLICY.probes, intervalSeconds: 1, count: 1 } },
    probeCostMs: 1100,
  });

  await watchdog.runOnce();
  const incomplete = events.find((event) => event.kind === 'health.round-incomplete')!;
  assert.match(incomplete.summary, /\bb\b/);
  // `a` was measured and failed; `b` was never measured, so nothing about `b` was decided or recorded.
  assert.ok(!events.some((event) => event.summary.includes('b failed')));
});

/*
 * What the ring is told about a member that still answers (docs/13, H5). Measured on the bench board,
 * 2026-12-01 to -10: 1731 of 1933 `health.degraded` events were one member's jitter over its limit for
 * a round or two, which no decision uses, and they pushed everything else out of the ring.
 */
const STEADY = [40, 41, 42, 43];
const JITTERY = [40, 900, 60, 880];

test('one round outside a limit, while the member answers, is not written to the ring', async () => {
  const { watchdog, events } = harness({ delays: { a: [...STEADY, ...JITTERY, ...STEADY] }, now: 'a' });
  await watchdog.runOnce();
  await watchdog.runOnce(); // jitter far over the limit, every probe answered
  await watchdog.runOnce();
  assert.deepEqual(events, []);
});

test('a member outside its limits for as many rounds as a decision takes is recorded once, and so is its recovery', async () => {
  const { watchdog, events } = harness({
    delays: { a: [...STEADY, ...JITTERY, ...JITTERY, ...JITTERY, ...STEADY, ...STEADY] },
    now: 'a',
  });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.equal(events.length, 0, 'the first failing round is still only a sample');
  await watchdog.runOnce(); // the second in a row: `failStreak` is 2 in this harness
  await watchdog.runOnce();
  await watchdog.runOnce();
  await watchdog.runOnce();
  const kinds = events.map((event) => event.kind).filter((kind) => kind.startsWith('health.degraded') || kind === 'health.recovered');
  assert.deepEqual(kinds, ['health.degraded', 'health.recovered']);
  assert.match(events.find((event) => event.kind === 'health.degraded')!.summary, /for 2 rounds in a row: jitter/);
});

test('a member that stops answering is recorded at once, on the first such round', async () => {
  const { watchdog, events } = harness({ delays: { a: [...STEADY, null, null, null, null] }, now: 'a' });
  await watchdog.runOnce();
  await watchdog.runOnce();
  assert.deepEqual(
    events.map((event) => event.kind),
    ['health.degraded'],
  );
  assert.match(events[0]!.summary, /nothing answered/);
});

test('a recovery is not recorded for a degradation the ring was never told about', async () => {
  const { watchdog, events } = harness({ delays: { a: [...JITTERY, ...STEADY] }, now: 'a' });
  await watchdog.runOnce(); // first sighting, outside its limits, answering: one round, not said
  await watchdog.runOnce();
  assert.deepEqual(events, []);
});
