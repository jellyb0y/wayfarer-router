/**
 * Notices a member that has stopped sending while clients still send to it, within seconds, and moves
 * what is open off it.
 *
 * The symptom it exists for (bench board, 2026-11-14 13:43:23): the server of the Hysteria 2 member
 * carrying everything stopped sending — the kernel counted under 0.15 KB/s arriving from it for 83 s
 * while the board kept sending it 0.6-4.2 KB/s — and clients waited 34 s for the feed's `urltest` to
 * notice, on a 60 s check. And when a `urltest` does move, it moves only new connections
 * (`interrupt_exist_connections: false` in the feed), so everything already open stays on the silent
 * member until each application gives up on its own.
 *
 * ## What is read
 *
 * The core's own connection table, once a second: for every member, which connections received
 * anything and which sent anything since the last look. Nothing is sent and nothing is tested to read
 * it. Per-connection counters, not per-member sums: a sum falls when a connection closes, and a
 * connection is not followed across that.
 *
 * Measured on the bench board, 2026-12-11, with about 100 connections open (a 70 KB list): one look costs
 * this process about 9 ms of CPU and the core about 24 ms to write the list — together some 3 % of one of
 * the board's four cores at one look a second.
 *
 * ## What counts as a stall
 *
 * For {@link STALL_SILENT_MS}, **no** connection through the member received a byte, while connections
 * to at least {@link STALL_MIN_SENDERS} different destinations through it sent something. Silence alone is not it:
 * on the bench board (2026-12-10 20:09-20:24, per second) a member carrying three idle connections
 * received nothing for 27 s and was perfectly well, while members carrying 12 and 97 connections never
 * went two seconds without one of them receiving. Senders are what make silence mean something, and
 * several of them, because one connection uploading a file sends for minutes and receives nothing.
 * **Only TCP connections count as senders.** A UDP flow that sends and is never answered is ordinary —
 * a datagram to a peer that is gone, a probe nobody replies to — and says nothing about the member:
 * within twelve minutes of this watch first running on the bench board (2026-12-11 11:14:18) three UDP
 * flows through the feed's UDP member did exactly that for 5 s while a request through the same member
 * answered in 210 ms. Anything received, on either protocol, still ends the silence.
 * **And senders are counted by where they send, not by how many they are.** One destination that does
 * not answer is that destination's fault however many connections go to it: at 13:32:40 the same day
 * the watch recorded four connections sending into silence through a member a request then crossed in
 * 217 ms — and the four were this daemon's own health probes of another group's member, whose server
 * has not answered for weeks, dialled through this group. Several destinations falling silent at once
 * is what a member does; one is what a server does.
 * The two thresholds are chosen from that quarter of an hour and from the one recorded stall, not from
 * a distribution. [assumption]
 *
 * ## What it does, and what it leaves to the core
 *
 * It does not choose a member. It asks the core to test the silent one — one request through it, the
 * same test the core's `urltest` makes. Read from the core's source (sing-box 1.14.0,
 * `experimental/clashapi/proxies.go`): a failed test removes the member's result, and every `urltest`
 * group holding the member re-chooses at once. So:
 *
 * * the test fails and a `urltest` moves — the connections still on the silent member are closed, so
 *   each application reconnects through the member the core chose instead of waiting out its own
 *   timeout;
 * * the test fails and nothing moves — no other member is better; nothing is closed, because the
 *   connections would only come back to the same member;
 * * the test **answers** — new requests get through and old connections do not. Recorded, once it
 *   has lasted through two judgments, and left alone: seen once (2026-11-13 15:36, about 40 connections receiving nothing while a test through the
 *   same member answered in 261 ms), not understood, and closing connections on a guess would break
 *   whatever was merely uploading.
 *
 * This is a departure from running the feed exactly as the core would: the feed asks for a check every
 * 60 s and for open connections to be left alone. It is made for one case only — a member that the
 * core's own test also finds dead.
 */

import type { ObserverRegistry } from './observers.ts';
import type { ProxyEntry } from '../platform/core-api.ts';
import type { CoreConnection } from './liveness.ts';

export const STALL_CHECK_MS = 1_000;
/**
 * Was 5 s until 2026-12-17. On the bench board that day a server stopped for eight seconds in pieces,
 * the longest unbroken silence 3 s, and four silences of 10-30 s before it brought no event at all.
 * Counted over the same two hours through the selected member: silence while sending lasted 1 s 161
 * times, 2 s 17 times, 3 s or more 12 times — so 1 s would test the member about once a minute for
 * nothing (and a test moves the feed's `urltest`), and 2 s costs a tenth of that.
 */
export const STALL_SILENT_MS = 2_000;
export const STALL_MIN_SENDERS = 3;
/**
 * No longer than the silence it confirms: a member that answers within this is not the member that
 * went silent, and waiting longer is time the open connections spend on a dead one.
 */
export const STALL_TEST_TIMEOUT_MS = 2_000;
/**
 * After a member was judged, how long before it is judged again. A member that stays silent with
 * nowhere better to go would otherwise be tested every second.
 */
export const STALL_REST_MS = 30_000;

export interface StallWatch {
  check(): Promise<void>;
  stop(): void;
}

type Event = { level: 'info' | 'warn' | 'error'; kind: string; summary: string; detail?: unknown };

interface MemberState {
  /** When a connection through it last received anything, or when it was first seen. */
  receivedAt: number;
  /** Destinations that connections have sent to since then. */
  senders: Set<string>;
  restUntil: number;
  /** Judgments in a row, with nothing received in between, in which the core's test answered. */
  oneWay: number;
}

export function watchForStalls(input: {
  observers: ObserverRegistry;
  core: {
    connections(): Promise<CoreConnection[] | null>;
    proxies(): Promise<ProxyEntry[]>;
    delay(outbound: string, url: string, timeoutMs: number): Promise<number | null>;
    closeThrough?(selector: string, keep: string): Promise<number | null>;
  };
  /** The URL the test asks for, or `null` when the profile names none. Read when a test is made. */
  testUrl: () => string | null;
  /** An apply is running: the core may be restarting, and what it reports is the apply's. */
  applying: () => boolean;
  record: (event: Event) => void;
  checkMs?: number;
  /** Monotonic milliseconds; injected so the timings can be tested without waiting. */
  now?: () => number;
  /** Starts the timer; off in tests, which call `check` themselves. */
  start?: boolean;
}): StallWatch {
  const checkMs = input.checkMs ?? STALL_CHECK_MS;
  const now = input.now ?? (() => performance.now());
  const observer = input.observers.register({
    name: 'member-stall',
    watches: 'whether a member that clients are sending to has stopped sending anything back',
    // A look that judges a member waits for the core's test, so the cadence promised is the slowest look.
    everyMs: checkMs + STALL_TEST_TIMEOUT_MS + 2_000,
  });

  const members = new Map<string, MemberState>();
  /** The counters each connection had at the last look. */
  let seen = new Map<string, { download: number; upload: number }>();

  const judge = async (member: string, state: MemberState, at: number): Promise<string> => {
    const silentSeconds = Math.round((at - state.receivedAt) / 1_000);
    const senders = state.senders.size;
    state.restUntil = at + STALL_REST_MS;
    const what = `connections to ${String(senders)} destinations through ${member} sent and none received anything for ${String(silentSeconds)} s`;

    const holding = (await input.core.proxies()).filter(
      (entry) => entry.type === 'URLTest' && entry.now === member && (entry.all ?? []).includes(member),
    );
    if (holding.length === 0) return `${what}; no urltest group of the core is on it, so nothing here acts`;
    const url = input.testUrl();
    if (url === null) return `${what}; the profile names no probe endpoint to test it with`;

    const ms = await input.core.delay(member, url, STALL_TEST_TIMEOUT_MS);
    if (ms !== null) {
      /*
       * Written to the ring only the second time in a row — that is, when nothing at all has arrived
       * through the member between two judgments, {@link STALL_REST_MS} apart. Once is what a member
       * that has just been chosen looks like while it carries little: on the bench board, 2026-12-11
       * 15:35:47, three destinations sent and nothing arrived for 9 s on a member the core had moved to
       * a minute earlier, among them a server that never answers and a client retrying one address;
       * megabytes were arriving through it seconds later. The case this is kept for (2026-11-13, about a
       * minute of open connections receiving nothing while a test answered) lasts through two.
       */
      state.oneWay += 1;
      if (state.oneWay === 2) {
        observer.acted(`recorded that ${member} is silent on open connections and answers a new request`);
        input.record({
          level: 'warn',
          kind: 'egress.one-way',
          summary:
            `${what}, for the second time in ${String(Math.round(STALL_REST_MS / 1_000))} s with nothing arriving in between, ` +
            `yet a new request through it answered in ${String(ms)} ms; nothing was moved or closed`,
          detail: { member, senders, silentSeconds, testMs: ms, groups: holding.map((entry) => entry.name) },
        });
      }
      return `${what}; a new request through it answered in ${String(ms)} ms, so nothing was done`;
    }
    state.oneWay = 0;

    // The failed test made the core re-choose; read what it chose rather than assume.
    const after = await input.core.proxies();
    const moved: { group: string; to: string; closed: number | null }[] = [];
    const stayed: string[] = [];
    for (const group of holding) {
      const to = after.find((entry) => entry.name === group.name)?.now ?? null;
      if (to === null || to === member) {
        stayed.push(group.name);
        continue;
      }
      const closed = (await input.core.closeThrough?.(group.name, to)) ?? null;
      moved.push({ group: group.name, to, closed });
    }

    if (moved.length > 0) {
      const said = moved
        .map((entry) => `${entry.group} is on ${entry.to}${entry.closed === null ? '' : `, ${String(entry.closed)} connections left behind were closed`}`)
        .join('; ');
      observer.acted(`${member} went silent; ${said}`);
      input.record({
        level: 'warn',
        kind: 'egress.stall-moved',
        summary: `${what}, and a request through it went unanswered for ${String(STALL_TEST_TIMEOUT_MS / 1_000)} s; ${said}`,
        detail: { member, senders, silentSeconds, moved, stayed },
      });
      return `${what}; ${said}`;
    }

    observer.acted(`recorded that ${member} is silent and nothing better is offered`);
    input.record({
      level: 'warn',
      kind: 'egress.stalled',
      summary:
        `${what}, and a request through it went unanswered for ${String(STALL_TEST_TIMEOUT_MS / 1_000)} s; ` +
        `${stayed.join(', ')} stayed on it, so nothing was closed`,
      detail: { member, senders, silentSeconds, stayed },
    });
    return `${what}; ${stayed.join(', ')} stayed on it`;
  };

  const look = async (): Promise<void> => {
    if (input.applying()) {
      // What the core reports while it is being restarted is the apply's, and the clocks start again.
      members.clear();
      seen = new Map();
      observer.looked('an apply is running; not judged');
      return;
    }
    const connections = await input.core.connections();
    if (connections === null) {
      observer.looked('the core’s connection list could not be read');
      return;
    }
    const at = now();
    const next = new Map<string, { download: number; upload: number }>();
    const received = new Set<string>();
    const sent = new Map<string, string[]>();
    const carrying = new Map<string, number>();
    for (const connection of connections) {
      const member = connection.chains[0];
      if (member === undefined) continue;
      const upload = connection.upload ?? 0;
      next.set(connection.id, { download: connection.download, upload });
      carrying.set(member, (carrying.get(member) ?? 0) + 1);
      // A connection not seen before is measured from nothing: what it carries, it carried since the last look.
      const before = seen.get(connection.id) ?? { download: 0, upload: 0 };
      if (connection.download > before.download) received.add(member);
      // A connection whose protocol the core did not state is counted: silence about it is not evidence it is UDP.
      // A connection whose destination the core did not state counts for itself.
      if (upload > before.upload && connection.network !== 'udp') {
        sent.set(member, [...(sent.get(member) ?? []), connection.destination ?? `#${connection.id}`]);
      }
    }
    seen = next;

    const said: string[] = [];
    for (const [member, count] of carrying) {
      let state = members.get(member);
      if (state === undefined) {
        state = { receivedAt: at, senders: new Set(), restUntil: 0, oneWay: 0 };
        members.set(member, state);
      }
      if (received.has(member)) {
        state.receivedAt = at;
        state.senders.clear();
        state.oneWay = 0;
        continue;
      }
      for (const id of sent.get(member) ?? []) state.senders.add(id);
      if (at - state.receivedAt >= STALL_SILENT_MS && state.senders.size >= STALL_MIN_SENDERS && at >= state.restUntil) {
        said.push(await judge(member, state, at));
        // Judged: the next verdict needs a new silence, counted from now.
        state.receivedAt = now();
        state.senders.clear();
      } else if (state.senders.size > 0) {
        said.push(`${member}: ${String(count)} connections, sent to ${String(state.senders.size)} destination(s) and none received for ${String(Math.round((at - state.receivedAt) / 1_000))} s`);
      }
    }
    for (const member of [...members.keys()]) if (!carrying.has(member)) members.delete(member);

    observer.looked(said.length > 0 ? said.join('; ') : `${String(connections.length)} connections on ${String(carrying.size)} outbounds; every one that is sent to is answering`);
  };

  let running: Promise<void> | null = null;
  const check = (): Promise<void> => {
    running ??= look()
      .catch((error: unknown) => observer.looked(`the check failed: ${String(error)}`))
      .finally(() => {
        running = null;
      });
    return running;
  };

  const timer = input.start === false ? null : setInterval(() => void check(), checkMs);
  timer?.unref();
  observer.armed();

  return {
    check,
    stop(): void {
      if (timer !== null) clearInterval(timer);
    },
  };
}
