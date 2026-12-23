/**
 * Signing in to a network that asks for it before it lets anything through.
 *
 * On such a network the uplink has an address and nothing works: the tunnel cannot connect, and since
 * every client's traffic goes into the tunnel, no client is ever shown the page that would let it in.
 * The network sees one device — this one — so one client signing in is enough for all of them. See
 * `docs/20-captive-portal.md`.
 *
 * ## What it does
 *
 * Asks a plain HTTP question whose answer is known (an empty 204) straight over the uplink. Another answer
 * is the network speaking. Then, **when a person asks for it in the panel**, it opens a way past the tunnel
 * for that person's device alone, to the addresses of the sign-in page alone, until the network lets the
 * question through or ten minutes pass.
 *
 * ## Why the way is that narrow
 *
 * Everything on it leaves in the open, on a network chosen by nobody. A phone that is let out completely
 * for ten minutes sends its mail, its messengers and its push channel there. So names other than the
 * page's are refused and listed, and a person adds the ones the page turns out to need.
 *
 * What narrowness cannot do: an address may serve many sites, and a page behind a large front lets the
 * other sites on the same address through too, for whoever already knows their address.
 *
 * ## Why it does not ask all the time
 *
 * The question leaves outside the tunnel. While names resolve through the tunnel there is nothing to sign
 * in to, so nothing is asked.
 */

import { isIP } from 'node:net';
import { PORTAL_DNS_PORT } from '@wayfarer/schemas';
import type { PortalAnswer, PortalDevice, Uplink } from '../platform/portal.ts';
import { answerWithout, readAddresses, readQuestion, TYPE_A } from './dns-message.ts';
import { parseCidr, parseIpv4 } from './invariants.ts';
import type { ObserverRegistry } from './observers.ts';

export const PORTAL_CHECK_MS = 15_000;
/** With a window open: the person is looking at the panel, waiting for it to notice. */
export const PORTAL_OPEN_CHECK_MS = 3_000;
/** Between questions while the last answer was "nothing in the way" and no tunnel vouches for it. */
export const PORTAL_IDLE_MS = 60_000;
/** Long enough for a code to arrive by SMS. [assumption: chosen, not measured] */
export const PORTAL_WINDOW_SECONDS = 600;
const MAX_HOPS = 5;
/** A phone asks for dozens of names a minute; the list is for a person to read. */
const MAX_REFUSED = 40;
const MAX_PAGE_HOSTS = 40;

/** Asked when the profile names no address of this kind. Each answers an empty 204. */
export const DEFAULT_PORTAL_PROBES = ['http://connectivitycheck.gstatic.com/generate_204', 'http://cp.cloudflare.com/generate_204'];

export type PortalState = 'not-checked' | 'online' | 'sign-in' | 'no-answer' | 'no-uplink';

export interface PortalWindow {
  client: string;
  secondsRemaining: number;
  allowed: string[];
  /** Names the client asked for or the page mentions that are not open. The page's own come first. */
  refused: { host: string; onPage: boolean; asked: number }[];
}

export interface PortalView {
  state: PortalState;
  /** What the last look saw, for a person. */
  detail: string;
  uplink: string | null;
  signInUrl: string | null;
  checkedSecondsAgo: number | null;
  window: PortalWindow | null;
}

export type PortalRefusal = {
  ok: false;
  code:
    | 'not_an_access_point_client'
    | 'nothing_to_sign_in_to'
    | 'apply_in_progress'
    | 'portal_not_opened'
    | 'no_window'
    | 'host_not_seen'
    | 'host_not_resolved';
  message: string;
  hint: string;
};
export type PortalResult = { ok: true; view: PortalView } | PortalRefusal;

export interface PortalTarget {
  /** This device on the network it serves, as `address/prefix`; `null` when it serves none. */
  lan: string | null;
  endpoints: string[];
  /** Names resolving for clients proves the tunnel is up, and with it that nothing is in the way. */
  namesProveTunnel: boolean;
}

export interface CaptivePortal {
  check(): Promise<void>;
  view(): PortalView;
  open(client: string): Promise<PortalResult>;
  allow(host: string): Promise<PortalResult>;
  close(): Promise<PortalResult>;
  stop(): Promise<void>;
}

interface OpenWindow {
  /** The page it was opened for. Kept, because the network may stop answering while the person is on it. */
  url: string;
  client: string;
  uplink: Uplink;
  deadline: number;
  allowed: Set<string>;
  addresses: Set<string>;
  asked: Map<string, number>;
  pageHosts: Set<string>;
  relay: { close(): void };
}

type Event = { level: 'info' | 'warn' | 'error'; kind: string; summary: string; detail?: unknown };

export function watchCaptivePortal(input: {
  observers: ObserverRegistry;
  device: PortalDevice;
  target: () => PortalTarget;
  /** Whether names resolve for clients right now; `null` when that is not known. */
  namesAnswer: () => boolean | null;
  applying: () => boolean;
  record: (event: Event) => void;
  /** The network let the question through after a sign-in: whatever waits for a tunnel can look now. */
  onSignedIn?: () => void;
  now?: () => number;
  start?: boolean;
}): CaptivePortal {
  const now = input.now ?? (() => performance.now());
  const observer = input.observers.register({
    name: 'captive-portal',
    watches: 'whether the network this device is on wants somebody to sign in before it lets anything through',
    everyMs: PORTAL_CHECK_MS,
  });

  let state: PortalState = 'not-checked';
  let detail = 'not looked at yet';
  let uplinkName: string | null = null;
  let signInUrl: string | null = null;
  let checkedAt: number | null = null;
  let window: OpenWindow | null = null;
  let stopped = false;
  /** Whether the ring already holds this network's request for a sign-in. */
  let said = false;

  /*
   * One thing at a time: a check that finishes after a person closed the window, or two requests to open
   * one, would each leave half of the way standing. Name queries are not in the queue — they only read
   * the window and add addresses to it.
   */
  let tail: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = tail.then(work);
    tail = mine.catch(() => undefined);
    return mine;
  };

  const settle = (next: PortalState, saw: string, url: string | null = null): void => {
    state = next;
    detail = saw;
    signInUrl = url;
    checkedAt = now();
    observer.looked(saw);
    observer.failing(next === 'sign-in' ? `${saw}; nothing works until somebody signs in` : null);
    // Once per network, not once per look: a network that answers every other time is still one network.
    if (next === 'online' || next === 'no-uplink') said = false;
    if (next === 'sign-in' && !said) {
      said = true;
      input.record({
        level: 'warn',
        kind: 'portal.found',
        summary: `the network on ${uplinkName ?? 'the uplink'} wants a sign-in before it lets anything through`,
        // The host and not the address: the rest of it can carry a session of the network's.
        detail: { uplink: uplinkName, host: hostOf(url) },
      });
    }
  };

  /** Asks, follows the network to its page, and says what was found there. */
  const look = async (uplink: Uplink): Promise<{ hosts: Set<string>; mentioned: Set<string> } | null> => {
    uplinkName = uplink.interfaceName;
    const probes = portalProbes(input.target().endpoints);
    let last: PortalAnswer = { ok: false, reason: 'nothing asked' };
    for (const probe of probes) {
      last = await input.device.get(probe, uplink);
      const verdict = judge(last);
      if (verdict === 'online') {
        settle('online', `${hostOf(probe) ?? probe} answered over ${uplink.interfaceName}: nothing is in the way`);
        return null;
      }
      if (verdict === 'unclear') continue;
      const found = await follow(probe, last as Extract<PortalAnswer, { ok: true }>, (url) => input.device.get(url, uplink));
      settle('sign-in', `${uplink.interfaceName}: the network answers with its own page at ${hostOf(found.url) ?? 'an unreadable address'}`, found.url);
      return found;
    }
    settle('no-answer', `no known address answers over ${uplink.interfaceName} (${last.ok ? `HTTP ${String(last.status)}` : last.reason})`);
    return null;
  };

  const shut = async (why: string, level: 'info' | 'warn' = 'info'): Promise<void> => {
    if (window === null) return;
    const closing = window;
    window = null;
    closing.relay.close();
    await input.device.close();
    observer.acted(`closed the way past the tunnel: ${why}`);
    input.record({
      level,
      kind: 'portal.closed',
      summary: `the way past the tunnel for ${closing.client} is closed: ${why}`,
      detail: { client: closing.client, allowed: [...closing.allowed], addresses: [...closing.addresses] },
    });
  };

  const remaining = (open: OpenWindow): number => Math.max(0, Math.ceil((open.deadline - now()) / 1_000));

  /** Addresses that may be reached past the tunnel: never this device's own network, never a non-destination. */
  const admissible = (address: string): boolean => {
    const value = parseIpv4(address);
    const lan = input.target().lan;
    const own = lan === null ? null : parseCidr(lan);
    if (value === null || own === null) return false;
    if (value >= own.networkStart && value <= own.networkEnd) return false;
    const first = value >>> 24;
    return first !== 0 && first !== 127 && first < 224;
  };

  const admit = async (open: OpenWindow, addresses: string[]): Promise<number> => {
    const good = addresses.filter(admissible);
    const fresh = good.filter((address) => !open.addresses.has(address));
    // The window may have closed while the name was being resolved.
    if (fresh.length > 0 && window === open && remaining(open) > 0) {
      await input.device.admit(open.client, fresh, remaining(open));
      for (const address of fresh) open.addresses.add(address);
    }
    return good.length;
  };

  const answerName = async (query: Buffer): Promise<Buffer | null> => {
    const open = window;
    const question = readQuestion(query);
    if (open === null || question === null) return null;
    if (!isAllowed(question.name, open.allowed)) {
      if (open.asked.has(question.name) || open.asked.size < MAX_REFUSED) {
        open.asked.set(question.name, (open.asked.get(question.name) ?? 0) + 1);
      }
      return answerWithout(query, question, 'refused');
    }
    // Only IPv4 is let through, so an IPv6 address or a hint about one would be a dead end.
    if (question.type !== TYPE_A) return answerWithout(query, question, 'empty');
    const reply = await input.device.forward(query, open.uplink);
    if (reply === null) return null;
    // Before the reply goes back: the client connects the moment it has it.
    await admit(open, readAddresses(reply));
    return reply;
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    const { lan, namesProveTunnel } = input.target();
    if (window !== null) {
      if (lan === null) return await shut('this device serves no network any more');
      if (input.applying()) return await shut('a configuration is being applied', 'warn');
      if (remaining(window) === 0) return await shut('the time for signing in ran out', 'warn');
    }
    if (input.applying()) return observer.looked('an apply is running; not asked');
    if (lan === null) return settle('not-checked', 'this device serves no network, so there is nobody to sign in');
    if (window === null && namesProveTunnel && input.namesAnswer() === true) {
      return settle('online', 'names resolve through the tunnel, so nothing is in the way; not asked');
    }
    if (window === null && state === 'online' && !namesProveTunnel && checkedAt !== null && now() - checkedAt < PORTAL_IDLE_MS) {
      return observer.looked(detail);
    }

    const uplink = await input.device.uplink();
    if (uplink === null) {
      await shut('the uplink is gone', 'warn');
      uplinkName = null;
      return settle('no-uplink', 'no uplink has a default route');
    }
    if (window !== null && (uplink.interfaceName !== window.uplink.interfaceName || uplink.address !== window.uplink.address)) {
      await shut('the uplink changed', 'warn');
    }
    const found = await look(uplink);
    // Read again through a call: `shut` above may have ended it, which the compiler cannot see.
    const open = currentWindow();
    if (open === null) return;
    if (reachedNetwork()) {
      await shut('the network lets traffic through');
      input.record({ level: 'info', kind: 'portal.signed-in', summary: `signed in to the network on ${uplink.interfaceName}`, detail: { uplink: uplink.interfaceName } });
      input.onSignedIn?.();
      return;
    }
    if (found !== null) for (const host of [...found.hosts, ...found.mentioned]) if (open.pageHosts.size < MAX_PAGE_HOSTS) open.pageHosts.add(host);
    // A reload of the firewall empties the sets. Adding what is already there changes nothing.
    await input.device.admit(open.client, [...open.addresses], remaining(open));
  };
  const currentWindow = (): OpenWindow | null => window;
  const reachedNetwork = (): boolean => state === 'online';

  const view = (): PortalView => ({
    state,
    detail,
    uplink: uplinkName,
    signInUrl: window?.url ?? signInUrl,
    checkedSecondsAgo: checkedAt === null ? null : Math.max(0, Math.round((now() - checkedAt) / 1_000)),
    window:
      window === null
        ? null
        : { client: window.client, secondsRemaining: remaining(window), allowed: [...window.allowed], refused: refusedIn(window) },
  });

  const open = async (client: string): Promise<PortalResult> => {
    const { lan } = input.target();
    const own = lan === null ? null : parseCidr(lan);
    const address = parseIpv4(client);
    if (own === null || address === null || address < own.networkStart || address > own.networkEnd || client === own.address) {
      return {
        ok: false,
        code: 'not_an_access_point_client',
        message: 'The way past the tunnel is opened for the device that asks, and this request did not come from a device on the access point.',
        hint: 'connect to this device’s own Wi-Fi and open the panel there',
      };
    }
    if (input.applying()) {
      return { ok: false, code: 'apply_in_progress', message: 'A configuration is being applied.', hint: 'try again when it has finished' };
    }
    await shut('it was opened again');
    const uplink = await input.device.uplink();
    // Asked again rather than remembered: the address of the page can carry a session that has expired.
    const found = uplink === null ? null : await look(uplink);
    if (uplink === null || found === null || signInUrl === null) {
      if (uplink === null) settle('no-uplink', 'no uplink has a default route');
      return { ok: false, code: 'nothing_to_sign_in_to', message: `No sign-in page was found: ${detail}.`, hint: 'nothing was opened' };
    }

    const literals = [...found.hosts].filter((host) => isIP(host) !== 0);
    if (literals.some((host) => !admissible(host))) {
      return {
        ok: false,
        code: 'portal_not_opened',
        message: `The sign-in page is at ${literals.join(', ')}, inside the network this device serves (${lan ?? ''}).`,
        hint: 'change this device’s own network on the Network screen, then sign in',
      };
    }

    let relay: { close(): void } | null = null;
    try {
      relay = await input.device.relay(own.address, PORTAL_DNS_PORT, answerName);
      await input.device.open(client, uplink, PORTAL_WINDOW_SECONDS);
      const opened: OpenWindow = {
        url: signInUrl,
        client,
        uplink,
        deadline: now() + PORTAL_WINDOW_SECONDS * 1_000,
        allowed: new Set(found.hosts),
        addresses: new Set(),
        asked: new Map(),
        pageHosts: new Set(found.mentioned),
        relay,
      };
      window = opened;
      // Now rather than on the first query: the client may have the name already, or ask somebody else.
      for (const host of found.hosts) await admit(opened, await input.device.resolve(host, uplink));
    } catch (error) {
      window = null;
      relay?.close();
      await input.device.close();
      return {
        ok: false,
        code: 'portal_not_opened',
        message: `The way past the tunnel could not be opened: ${error instanceof Error ? error.message : String(error)}`,
        hint: 'if the firewall in force was generated before this feature existed, apply the profile once',
      };
    }
    observer.acted(`opened a way past the tunnel for ${client}`);
    input.record({
      level: 'warn',
      kind: 'portal.opened',
      summary: `${client} may reach ${[...found.hosts].join(', ')} past the tunnel for ${String(PORTAL_WINDOW_SECONDS / 60)} minutes, to sign in to the network`,
      detail: { client, hosts: [...found.hosts], uplink: uplink.interfaceName },
    });
    arm();
    return { ok: true, view: view() };
  };

  const allow = async (host: string): Promise<PortalResult> => {
    const open = window;
    if (open === null) return { ok: false, code: 'no_window', message: 'Nobody is signing in.', hint: 'open the sign-in first' };
    const name = host.trim().toLowerCase();
    // Only what the page or the client named, so this cannot be used to open an address of one's choosing.
    if (!open.asked.has(name) && !open.pageHosts.has(name)) {
      return { ok: false, code: 'host_not_seen', message: `${name} was not asked for during this sign-in.`, hint: 'choose one of the refused names' };
    }
    const count = await admit(open, await input.device.resolve(name, open.uplink));
    if (count === 0) {
      return { ok: false, code: 'host_not_resolved', message: `The network gives no usable address for ${name}.`, hint: 'nothing was opened for it' };
    }
    open.allowed.add(name);
    input.record({
      level: 'warn',
      kind: 'portal.host-allowed',
      summary: `${open.client} may also reach ${name} past the tunnel until the sign-in ends`,
      detail: { client: open.client, host: name },
    });
    return { ok: true, view: view() };
  };

  let running: Promise<void> | null = null;
  const check = (): Promise<void> => {
    running ??= inTurn(tick)
      .catch((error: unknown) => observer.looked(`the check failed: ${String(error)}`))
      .finally(() => {
        running = null;
      });
    return running;
  };

  let timer: NodeJS.Timeout | null = null;
  const arm = (): void => {
    if (input.start === false || stopped) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => void check().finally(arm), window === null ? PORTAL_CHECK_MS : PORTAL_OPEN_CHECK_MS);
    timer.unref();
  };

  observer.armed();
  if (input.start !== false) {
    // What a previous process left open is nobody's now.
    void inTurn(() => input.device.close()).catch(() => undefined);
    arm();
  }

  return {
    check,
    view,
    open: (client) => inTurn(() => open(client)),
    allow: (host) => inTurn(() => allow(host)),
    close: () =>
      inTurn(async () => {
        await shut('closed on request');
        return { ok: true, view: view() };
      }),
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      await inTurn(() => shut('the daemon is stopping'));
    },
  };
}

/** The profile's own probe addresses that promise an empty 204; any other answer from one is the network's. */
export function portalProbes(endpoints: string[]): string[] {
  const own = endpoints.filter((url) => /^http:\/\/[^/]+\/(?:.*\/)?generate_204$/.test(url));
  return own.length > 0 ? own : DEFAULT_PORTAL_PROBES;
}

function judge(answer: PortalAnswer): 'online' | 'portal' | 'unclear' {
  if (!answer.ok) return 'unclear';
  if (answer.status === 204) return 'online';
  if (answer.status >= 300 && answer.status < 400) return answer.location === null ? 'unclear' : 'portal';
  if (answer.status === 511) return 'portal';
  // An empty 200 is what a caching proxy makes of a 204. A page has something in it.
  if (answer.status === 200) return answer.body.trim() === '' ? 'online' : 'portal';
  return 'unclear';
}

/** Follows the network from its first answer to its page. Stops, keeping what it has, at anything it cannot read. */
export async function follow(
  probe: string,
  first: { status: number; location: string | null; body: string },
  get: (url: string) => Promise<PortalAnswer>,
): Promise<{ url: string; hosts: Set<string>; mentioned: Set<string> }> {
  let at = probe;
  let answer = first;
  let entry: string | null = null;
  const hosts = new Set<string>();
  const mentioned = new Set<string>();
  for (let hop = 0; hop < MAX_HOPS; hop += 1) {
    const next = nextUrl(at, answer);
    if (next === null) {
      // The page itself, or an answer in place of the probe's: this is the address to open.
      entry ??= at;
      hosts.add(hostOf(at)!);
      for (const host of hostsIn(answer.body)) mentioned.add(host);
      break;
    }
    // The first hop is what the browser is given, so that it walks the rest itself and collects the cookies.
    entry ??= next;
    hosts.add(hostOf(next)!);
    const reply = await get(next);
    if (!reply.ok) break;
    at = next;
    answer = reply;
  }
  for (const host of hosts) mentioned.delete(host);
  return { url: entry ?? probe, hosts, mentioned };
}

function nextUrl(from: string, answer: { status: number; location: string | null; body: string }): string | null {
  const refresh = /<meta[^>]+http-equiv\s*=\s*["']?refresh["']?[^>]*content\s*=\s*["'][^"']*?url\s*=\s*([^"'>\s]+)/i.exec(answer.body)?.[1];
  const target = answer.status >= 300 && answer.status < 400 && answer.location !== null ? answer.location : refresh;
  if (target === undefined) return null;
  try {
    const url = new URL(target.replaceAll('&amp;', '&'), from);
    // Given to a browser as a link, so nothing but the two schemes a page can have.
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.username = '';
    url.password = '';
    return url.href === from ? null : url.href;
  } catch {
    return null;
  }
}

/** Every host written out as an address in a page, scripts included. Bounded; order of appearance. */
function hostsIn(body: string): string[] {
  const found = new Set<string>();
  for (const match of body.matchAll(/(?:https?:)?\\?\/\\?\/((?:[a-z0-9](?:[a-z0-9-]{0,62})\.)+[a-z]{2,24})(?=[:/"'\\?\s)<])/gi)) {
    found.add(match[1]!.toLowerCase());
    if (found.size >= MAX_PAGE_HOSTS) break;
  }
  return [...found];
}

function hostOf(url: string | null): string | null {
  if (url === null) return null;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isAllowed(name: string, allowed: Set<string>): boolean {
  for (const host of allowed) if (name === host || name.endsWith(`.${host}`)) return true;
  return false;
}

function refusedIn(open: OpenWindow): PortalWindow['refused'] {
  const names = new Set([...open.pageHosts, ...open.asked.keys()]);
  return [...names]
    .filter((host) => !isAllowed(host, open.allowed))
    .map((host) => ({ host, onPage: open.pageHosts.has(host), asked: open.asked.get(host) ?? 0 }))
    .sort((a, b) => Number(b.onPage) - Number(a.onPage) || b.asked - a.asked)
    .slice(0, MAX_REFUSED);
}
