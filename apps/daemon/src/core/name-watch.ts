/**
 * Asks the resolver clients are handed for a name nothing can have cached, and says when it stops answering.
 *
 * The symptom it exists for (bench board, 2026-12-10): twice in one evening every foreign name stopped
 * resolving for about a minute — 20:10:45-20:12:00 and 21:23:21-21:24:25 — while the tunnel carried
 * traffic and new connections through it opened in 165-230 ms. To a person that is the tunnel being
 * down: nothing new opens. The core, logging at `warn`, wrote nothing; the watchdog measures members by
 * address and never asks a name; the event ring held ten days of health events and not one line about a
 * resolver. So those minutes existed only in the memory of whoever was holding a phone.
 *
 * ## What is asked, and of whom
 *
 * The resolver DHCP hands a client — the device's own address on the local network — for
 * `wf-<random>.<host of the first probe endpoint>`. Through that resolver because it is the one a client
 * uses: on the bench board a query from this process to it reached the core's DNS router and came back
 * in 73 ms (2026-12-11). A random label because the core caches answers by name, and a name asked twice
 * measures the cache. Under the profile's own probe host because that name is already this profile's
 * statement of "a neutral name that must work through the egress".
 *
 * The answer to such a name is that it does not exist, and that **is** an answer: what is judged is
 * whether the resolver replied, not what it said.
 *
 * ## What counts as silent
 *
 * {@link MISSES_TO_CALL_SILENT} consecutive unanswered queries. One is noise: of about 25 000 queries
 * to four public resolvers through this board's tunnel on 2026-12-10 (21:27-00:00), five went unanswered.
 * Two of those five were consecutive, four seconds apart, to one resolver through one member — so two
 * in a row can be chance as well, and such a pair is recorded here as the ten seconds without names
 * that it was.
 *
 * ## What it does
 *
 * Records the beginning and the end, with how long it lasted and which path the egress was on, and
 * reads as failing in between. It repairs nothing: what to do about a silent resolver is not known yet
 * (docs/13, H0 and H2), and an instrument that also acts hides what it was built to show.
 */

import type { ObserverRegistry } from './observers.ts';

/** Five seconds: an outage of a minute is seen within ten, and a query is about 150 bytes. */
export const NAME_WATCH_CHECK_MS = 5_000;
/** Under the check interval, so one look never overlaps the next. */
export const NAME_WATCH_TIMEOUT_MS = 3_000;
export const MISSES_TO_CALL_SILENT = 2;

export interface NameWatch {
  check(): Promise<void>;
  /** What the last query found; `null` before the first and whenever none can be asked. */
  answering(): boolean | null;
  stop(): void;
}

type Event = { level: 'info' | 'warn' | 'error'; kind: string; summary: string; detail?: unknown };

export interface NameWatchTarget {
  /** The resolver a client is handed, or `null` when this device serves no local network. */
  resolver: string | null;
  /** The host a random label is asked under, or `null` when the profile names none. */
  zone: string | null;
}

export function watchClientNames(input: {
  observers: ObserverRegistry;
  /** Read every look, so a profile that changes either is followed at once. */
  target: () => NameWatchTarget;
  ask: (server: string, host: string, timeoutMs: number) => Promise<{ answered: boolean; detail: string; ms: number }>;
  /** What the egress is on right now, in words, or `null` when it cannot be read. For the record only. */
  path?: () => Promise<string | null>;
  /** An apply is running: the core may be restarting, and its silence is the apply's. */
  applying: () => boolean;
  record: (event: Event) => void;
  checkMs?: number;
  /** Monotonic milliseconds; injected so the timings can be tested without waiting. */
  now?: () => number;
  /** A label no earlier query used; injected so a test can read the name that was asked. */
  label?: () => string;
  /** Starts the timer; off in tests, which call `check` themselves. */
  start?: boolean;
}): NameWatch {
  const checkMs = input.checkMs ?? NAME_WATCH_CHECK_MS;
  const now = input.now ?? (() => performance.now());
  const label = input.label ?? (() => Math.random().toString(36).slice(2, 12));
  const observer = input.observers.register({
    name: 'client-names',
    watches: 'whether a name no cache holds still resolves through the resolver clients are handed',
    everyMs: checkMs,
  });

  let misses = 0;
  /** When the first unanswered query of the current run was sent. */
  let firstMissAt: number | null = null;
  let silentSince: number | null = null;
  let lastDetail = '';
  let answering: boolean | null = null;

  const look = async (): Promise<void> => {
    const { resolver, zone } = input.target();
    if (resolver === null || zone === null) {
      answering = null;
      misses = 0;
      firstMissAt = null;
      silentSince = null;
      observer.looked(resolver === null ? 'this device serves no local network, so no client asks it a name' : 'the profile names no probe host to ask under');
      observer.failing(null);
      return;
    }
    if (input.applying()) {
      // Not counted either way: the core restarts inside an apply, and a resolver that is silent for
      // that reason says nothing about the path.
      misses = 0;
      firstMissAt = null;
      observer.looked('an apply is running; not asked');
      return;
    }

    const name = `wf-${label()}.${zone}`;
    const sentAt = now();
    const answer = await input.ask(resolver, name, NAME_WATCH_TIMEOUT_MS);

    answering = answer.answered;
    if (answer.answered) {
      if (silentSince !== null) {
        const lasted = Math.round((sentAt - silentSince) / 1_000);
        observer.acted(`recorded that names resolve again after ${String(lasted)} s`);
        input.record({
          level: 'info',
          kind: 'resolver.answering',
          summary: `names resolve through ${resolver} again, after ${String(lasted)} s without an answer`,
          detail: { resolver, zone, silentSeconds: lasted, answerMs: answer.ms, path: (await input.path?.().catch(() => null)) ?? null },
        });
      }
      misses = 0;
      firstMissAt = null;
      silentSince = null;
      observer.looked(`${resolver} answered for a never-seen name under ${zone} in ${String(answer.ms)} ms`);
      observer.failing(null);
      return;
    }

    misses += 1;
    firstMissAt ??= sentAt;
    lastDetail = answer.detail;
    if (misses >= MISSES_TO_CALL_SILENT && silentSince === null) {
      silentSince = firstMissAt;
      observer.acted('recorded that names stopped resolving');
      input.record({
        level: 'warn',
        kind: 'resolver.silent',
        summary:
          `names stopped resolving through ${resolver}: ${String(misses)} consecutive queries for a never-seen name ` +
          `under ${zone} got no answer (${answer.detail}); to a client nothing new opens, whatever is still connected`,
        detail: { resolver, zone, misses, last: answer.detail, path: (await input.path?.().catch(() => null)) ?? null },
      });
    }
    observer.looked(`${resolver} did not answer for a never-seen name under ${zone} (${answer.detail}); ${String(misses)} in a row`);
    if (silentSince !== null) {
      observer.failing(
        `names have not resolved through ${resolver} for ${String(Math.round((now() - silentSince) / 1_000))} s (${lastDetail})`,
      );
    }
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
    answering: () => answering,
    stop(): void {
      if (timer !== null) clearInterval(timer);
    },
  };
}

/** The host of a probe URL, or `null` when it has none or it is a literal address. */
export function probeZone(endpoints: string[]): string | null {
  for (const url of endpoints) {
    let host: string;
    try {
      host = new URL(url).hostname;
    } catch {
      continue;
    }
    if (host === '' || /^[0-9.]+$/.test(host) || host.includes(':')) continue;
    return host;
  }
  return null;
}
