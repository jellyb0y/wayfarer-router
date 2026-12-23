/**
 * The operating-system half of signing in to a network that asks for it: one request past the tunnel, the
 * way past the tunnel for one client, and the relay that answers that client's names.
 *
 * What to open, for whom and until when is decided in `core/captive-portal.ts`; nothing here decides.
 *
 * The way is made of three parts, and all three are needed. The client and the addresses go into two
 * nftables sets that the generated ruleset already refers to (`generate/firewall.ts`); packets that match
 * get a mark; and the policy rule added here sends marked packets to a table that holds only the uplink's
 * routes. The set elements carry a timeout, so if this process dies the kernel closes the way by itself:
 * the rule and the table that stay behind are consulted by nothing once no packet is marked.
 */

import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { randomInt } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { PORTAL_MARK, PORTAL_ROUTE_TABLE, PORTAL_RULE_PRIORITY } from '@wayfarer/schemas';
import { OWNED_TABLE, PORTAL_ADDRESSES_SET, PORTAL_CLIENT_SET } from '../core/desired-state.ts';
import { run } from './exec.ts';
import { NETWORKD_LINKS, resolversInLinkState, uplinkLookup } from './http.ts';
import type { NetReader } from './net.ts';

export interface Uplink {
  interfaceName: string;
  address: string;
  /** The uplink's own network, as `address/prefix` of this device on it. */
  cidr: string;
  gateway: string;
  resolvers: string[];
}

export type PortalAnswer =
  | { ok: true; status: number; location: string | null; body: string }
  | { ok: false; reason: string };

export interface PortalDevice {
  /** The interface the default route leaves by, or `null` when there is none. */
  uplink(): Promise<Uplink | null>;
  /** One GET from the uplink's address, names asked of the uplink's resolvers, redirects **not** followed. */
  get(url: string, uplink: Uplink): Promise<PortalAnswer>;
  resolve(host: string, uplink: Uplink): Promise<string[]>;
  /** Opens the way for `client`, with nothing reachable on it yet. Throws when it could not be opened. */
  open(client: string, uplink: Uplink, seconds: number): Promise<void>;
  /** Puts the client and these addresses in the sets, for `seconds` more. Safe to repeat. */
  admit(client: string, addresses: string[], seconds: number): Promise<void>;
  /** Closes it. Safe when nothing is open. */
  close(): Promise<void>;
  /** Answers UDP queries on `address:port` with whatever `answer` returns; `null` is no reply. */
  relay(address: string, port: number, answer: (query: Buffer) => Promise<Buffer | null>): Promise<{ close(): void }>;
  /** One query, as it is, to the first of the uplink's resolvers that replies. */
  forward(query: Buffer, uplink: Uplink): Promise<Buffer | null>;
}

const GET_TIMEOUT_MS = 5_000;
/** Enough of a page to read which hosts it names. */
const GET_MAX_BYTES = 256 * 1024;
const FORWARD_TIMEOUT_MS = 2_000;

export function createPortalDevice(options: {
  net: Pick<NetReader, 'routes' | 'addresses' | 'links'>;
  nftPath?: string;
  ipPath?: string;
  linksDirectory?: string;
  resolverPort?: number;
}): PortalDevice {
  const nft = options.nftPath ?? '/usr/sbin/nft';
  const ip = options.ipPath ?? '/usr/sbin/ip';
  const linksDirectory = options.linksDirectory ?? NETWORKD_LINKS;
  const resolverPort = options.resolverPort ?? 53;
  const table = String(PORTAL_ROUTE_TABLE);
  const priority = String(PORTAL_RULE_PRIORITY);
  const owned = `${OWNED_TABLE.family} ${OWNED_TABLE.name}`;

  const must = async (command: string, args: string[], stdin?: string): Promise<void> => {
    const result = await run(command, args, { timeoutMs: 5_000, ...(stdin === undefined ? {} : { stdin }) });
    if (result.code !== 0) throw new Error((result.stderr + result.stdout).trim() || `${command} failed`);
  };

  const removeRule = async (): Promise<void> => {
    // Until there is none: a daemon that died left one, and `ip rule add` does not notice a duplicate.
    for (let i = 0; i < 8; i += 1) {
      const result = await run(ip, ['-4', 'rule', 'del', 'priority', priority], { timeoutMs: 5_000 });
      if (result.code !== 0) return;
    }
  };

  const device: PortalDevice = {
    async uplink() {
      const [routes, addresses, links] = await Promise.all([options.net.routes(), options.net.addresses(), options.net.links()]);
      const defaults = routes
        .filter((route) => route.destination === 'default' && route.family === 'inet' && route.gateway !== null && route.device !== null)
        // A tunnel device has no link layer. One holding the default route is not a network to sign in to.
        .filter((route) => links.find((link) => link.name === route.device)?.linkType === 'ether')
        .sort((a, b) => (a.metric ?? 0) - (b.metric ?? 0));
      const chosen = defaults[0];
      if (chosen === undefined) return null;
      const interfaceName = chosen.device!;
      const own = addresses.find((entry) => entry.name === interfaceName && entry.family === 'inet' && (chosen.preferredSource === null || entry.address === chosen.preferredSource));
      if (own === undefined) return null;
      const state = await readFile(join(linksDirectory, String(own.ifindex)), 'utf8').catch(() => '');
      return {
        interfaceName,
        address: own.address,
        cidr: `${own.address}/${String(own.prefixLength)}`,
        gateway: chosen.gateway!,
        resolvers: resolversInLinkState(state).filter((address) => isIP(address) === 4),
      };
    },

    async get(url, uplink) {
      const target = new URL(url);
      const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
      const lookup = uplinkLookup(uplink.resolvers.map((address) => at(address, resolverPort)));
      // Without the uplink's resolvers the system one would ask through the tunnel, which is what is down.
      if (lookup === undefined && isIP(target.hostname) === 0) return { ok: false, reason: 'the network gave no resolver' };
      return await new Promise<PortalAnswer>((resolve) => {
        const fail = (error: unknown): void => {
          const code = (error as { code?: unknown } | null)?.code;
          resolve({ ok: false, reason: typeof code === 'string' ? code : 'no answer' });
        };
        const request = send(
          target,
          {
            signal: AbortSignal.timeout(GET_TIMEOUT_MS),
            localAddress: uplink.address,
            // No connection may outlive the question: a kept one would answer for the network of a minute ago.
            agent: false,
            headers: { 'user-agent': 'Mozilla/5.0 (compatible; connectivity check)', accept: 'text/html,*/*' },
            ...(lookup === undefined ? {} : { lookup }),
          },
          (response) => {
            const chunks: Buffer[] = [];
            let size = 0;
            const done = (): void =>
              resolve({
                ok: true,
                status: response.statusCode ?? 0,
                location: response.headers.location ?? null,
                body: Buffer.concat(chunks).toString('utf8'),
              });
            response.on('data', (chunk: Buffer) => {
              chunks.push(chunk);
              size += chunk.byteLength;
              if (size >= GET_MAX_BYTES) {
                done();
                response.destroy();
              }
            });
            response.on('end', done);
            response.on('error', fail);
          },
        );
        request.on('error', fail);
        request.end();
      });
    },

    async resolve(host, uplink) {
      if (isIP(host) === 4) return [host];
      if (uplink.resolvers.length === 0) return [];
      const resolver = new Resolver({ timeout: FORWARD_TIMEOUT_MS, tries: 1 });
      resolver.setServers(uplink.resolvers.map((address) => at(address, resolverPort)));
      return await resolver.resolve4(host).catch(() => []);
    },

    async open(client, uplink, seconds) {
      await device.close();
      try {
        // `onlink`, because some networks hand out a gateway outside the prefix they give.
        await must(ip, ['-4', 'route', 'replace', 'default', 'via', uplink.gateway, 'dev', uplink.interfaceName, 'onlink', 'table', table]);
        const network = networkOf(uplink.cidr);
        if (network !== null) {
          await must(ip, ['-4', 'route', 'replace', network, 'dev', uplink.interfaceName, 'src', uplink.address, 'table', table]);
        }
        await must(ip, ['-4', 'rule', 'add', 'fwmark', `0x${PORTAL_MARK.toString(16)}`, 'lookup', table, 'priority', priority]);
        await device.admit(client, [], seconds);
      } catch (error) {
        await device.close();
        throw error;
      }
    },

    async admit(client, addresses, seconds) {
      const element = (address: string): string => `${address} timeout ${String(Math.max(1, Math.ceil(seconds)))}s`;
      const lines = [`add element ${owned} ${PORTAL_CLIENT_SET} { ${element(client)} }`];
      if (addresses.length > 0) lines.push(`add element ${owned} ${PORTAL_ADDRESSES_SET} { ${addresses.map(element).join(', ')} }`);
      await must(nft, ['-f', '-'], `${lines.join('\n')}\n`);
    },

    async close() {
      // The sets first: they are what lets a packet through. Failure means there are none to empty.
      await run(nft, ['-f', '-'], {
        timeoutMs: 5_000,
        stdin: `flush set ${owned} ${PORTAL_CLIENT_SET}\nflush set ${owned} ${PORTAL_ADDRESSES_SET}\n`,
      });
      await removeRule();
      await run(ip, ['-4', 'route', 'flush', 'table', table], { timeoutMs: 5_000 });
    },

    async relay(address, port, answer) {
      const socket = createSocket('udp4');
      socket.on('message', (query, from) => {
        void answer(query)
          .catch(() => null)
          .then((reply) => {
            if (reply !== null) socket.send(reply, from.port, from.address, () => undefined);
          });
      });
      await new Promise<void>((resolve, reject) => {
        socket.once('error', reject);
        socket.bind(port, address, () => {
          socket.off('error', reject);
          // An error later belongs to one reply; without a listener it would end the process.
          socket.on('error', () => undefined);
          resolve();
        });
      });
      let closed = false;
      return {
        close(): void {
          if (closed) return;
          closed = true;
          // A query may still be waiting for its answer; `send` on a closed socket throws.
          socket.send = (() => undefined) as typeof socket.send;
          socket.close();
        },
      };
    },

    async forward(query, uplink) {
      for (const resolver of uplink.resolvers) {
        const reply = await exchange(query, resolver, resolverPort);
        if (reply !== null) return reply;
      }
      return null;
    },
  };
  return device;
}

/** `setServers` wants the port only when it is not the ordinary one. */
function at(address: string, port: number): string {
  return port === 53 ? address : `${address}:${String(port)}`;
}

async function exchange(query: Buffer, server: string, port: number): Promise<Buffer | null> {
  // An identifier of our own, so a reply can be matched to this question and not guessed from the client's.
  const id = randomInt(0, 0x10000);
  const sent = Buffer.from(query);
  sent.writeUInt16BE(id, 0);
  const socket = createSocket('udp4');
  return await new Promise<Buffer | null>((resolve) => {
    let settled = false;
    const finish = (reply: Buffer | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.close();
      resolve(reply);
    };
    const timer = setTimeout(() => finish(null), FORWARD_TIMEOUT_MS);
    socket.on('error', () => finish(null));
    socket.on('message', (reply, from) => {
      if (from.address !== server || from.port !== port || reply.length < 12 || reply.readUInt16BE(0) !== id) return;
      const answered = Buffer.from(reply);
      query.copy(answered, 0, 0, 2);
      finish(answered);
    });
    socket.send(sent, port, server, (error) => {
      if (error) finish(null);
    });
  });
}

function networkOf(cidr: string): string | null {
  const [address, prefix] = cidr.split('/');
  const bits = Number(prefix);
  // A /32 has no network to be on; the gateway is `onlink`.
  if (address === undefined || !Number.isInteger(bits) || bits < 1 || bits > 31) return null;
  const value = address.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  const start = value - (value % 2 ** (32 - bits));
  return `${[24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256).join('.')}/${String(bits)}`;
}
