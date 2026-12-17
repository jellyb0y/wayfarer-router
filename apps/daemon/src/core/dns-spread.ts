/**
 * Keeps the second tunnelled resolver on a different server from the first.
 *
 * `dns.overTunnelAlso` has the core ask two resolvers at once (`generate/core-config.ts`). Both used to
 * leave through the main selector, which makes them one path: measured on the bench board, 2026-12-17
 * 16:46:48-57, two independent sessions to one server stalled together for eight seconds on every
 * transport, a member on the group's other server answered in 56-126 ms throughout, and names had gone
 * unanswered to clients for 10-30 s four times in the quarter of an hour before.
 *
 * So the second resolver leaves through a selector of its own, and this points it at a member that
 *
 * * is offered next to the member carrying the egress by the same selector or `urltest` — in a feed's
 *   layout those are the feed's own alternatives for one purpose, so the resolver does not wander to
 *   an exit the feed keeps for something else;
 * * names a **different server address** in its settings; and
 * * answered the watchdog's last round — a dead member here would fail one branch of every query.
 *
 * With no such member the selector goes back to the main selector, which is what the profile meant
 * before this existed. A choice that still qualifies is kept: every move closes the resolver's
 * connection.
 *
 * Nothing here tests anything. It reads `/proxies` and what the watchdog already measured, because a
 * delay test writes into the history the feed's `urltest` chooses from (`docs/19-main-path-stalls.md`).
 */

import { CORE_TAGS } from '@wayfarer/schemas';

import type { ObserverRegistry } from './observers.ts';
import type { ProxyEntry } from '../platform/core-api.ts';

export const DNS_SPREAD_CHECK_MS = 5_000;

export interface DnsSpread {
  check(): Promise<void>;
  stop(): void;
}

type Event = { level: 'info' | 'warn' | 'error'; kind: string; summary: string; detail?: unknown };

export function spreadResolvers(input: {
  observers: ObserverRegistry;
  core: {
    proxies(): Promise<ProxyEntry[]>;
    select(selector: string, member: string): Promise<{ ok: boolean; message: string }>;
  };
  /** The egress group's members and the server each one's settings name; `null` with no such group. */
  servers: () => Map<string, string> | null;
  /** Whether the member answered the watchdog's last round; `null` when it has not been measured. */
  answers: (memberId: string) => boolean | null;
  /** An apply is running: the core may be restarting, and what it reports is the apply's. */
  applying: () => boolean;
  record: (event: Event) => void;
  checkMs?: number;
  /** Starts the timer; off in tests, which call `check` themselves. */
  start?: boolean;
}): DnsSpread {
  const checkMs = input.checkMs ?? DNS_SPREAD_CHECK_MS;
  const observer = input.observers.register({
    name: 'resolver-spread',
    watches: 'that the second tunnelled resolver leaves through another server than the first',
    everyMs: checkMs,
  });

  const look = async (): Promise<void> => {
    if (input.applying()) {
      observer.looked('an apply is running; not looked at');
      return;
    }
    const proxies = await input.core.proxies();
    const byName = new Map(proxies.map((entry) => [entry.name, entry]));
    const spread = byName.get(CORE_TAGS.dnsAlsoPath);
    if (spread === undefined || spread.all === null) {
      observer.looked('the running core has no path of its own for a second resolver');
      return;
    }
    const servers = input.servers();

    // The member carrying the egress, and whichever selector chose it.
    let chooser: ProxyEntry | null = null;
    let leaf: string = CORE_TAGS.selector;
    // Bounded by the number of outbounds: a selector cannot name itself, but a file somebody edited can.
    for (let steps = 0; steps <= proxies.length; steps += 1) {
      const entry = byName.get(leaf);
      if (entry === undefined || entry.now === null) break;
      chooser = entry;
      leaf = entry.now;
    }
    const leafServer = servers?.get(leaf) ?? null;

    const offered = new Set(spread.all);
    const candidates =
      servers === null || leafServer === null || chooser?.all == null
        ? []
        : chooser.all.filter((id) => {
            const server = servers.get(id);
            return offered.has(id) && server !== undefined && server !== leafServer && input.answers(id) === true;
          });
    const want = spread.now !== null && candidates.includes(spread.now) ? spread.now : (candidates[0] ?? CORE_TAGS.selector);

    if (spread.now === want) {
      observer.looked(
        want === CORE_TAGS.selector
          ? `the egress is on ${leaf}; no member beside it on another server answered the last health round, so both resolvers share its path`
          : `the egress is on ${leaf} (${String(leafServer)}), the second resolver on ${want} (${String(servers?.get(want))})`,
      );
      return;
    }

    const result = await input.core.select(CORE_TAGS.dnsAlsoPath, want);
    if (!result.ok) {
      observer.looked(`could not move the second resolver to ${want}: ${result.message}`);
      return;
    }
    const summary =
      want === CORE_TAGS.selector
        ? `the second resolver shares the egress's path again (${leaf}): no member beside it on another server answered the last health round`
        : `the second resolver now leaves through ${want} (${String(servers?.get(want))}), the egress being on ${leaf} (${String(leafServer)})`;
    observer.acted(summary);
    input.record({
      level: 'info',
      kind: 'resolver.path-moved',
      summary,
      detail: { from: spread.now, to: want, egressMember: leaf, egressServer: leafServer, server: servers?.get(want) ?? null },
    });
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
