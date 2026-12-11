/**
 * How the core reaches the resolvers that answer public names (2026-10-07).
 *
 * Both are TCP. Over UDP the core sent an A and an HTTPS query for one new name from one socket, back to
 * back; a NAT in front of the bench board dropped the second packet of the new flow, and the core waited
 * 10 s for the answer that never came — every new site a browser opened stalled for 10 s. The direct
 * resolver also had a `detour` to the empty `direct` outbound, which sing-box 1.14.0 refuses to start
 * with while `sing-box check` passes it. Measurements are in docs/04.
 */

import { strict as assert } from 'node:assert';
import test from 'node:test';

import { CORE_TAGS, emptyProfile, type ProfileDocument } from '@wayfarer/schemas';
import { generateCoreConfig, tunnelDnsTag } from '../src/core/generate/core-config.ts';

type Server = { type: string; tag: string; server?: string; detour?: string };

function servers(direct: string): Server[] {
  const base = emptyProfile({ name: 'Bench' }) as unknown as ProfileDocument;
  const profile = {
    ...base,
    dns: { ...base.dns, direct },
    tunnels: [
      {
        id: 'corp',
        name: 'Corp',
        enabled: true,
        onUnavailable: 'block',
        protocol: 'openvpn',
        config: { profile: 'client\n', interfaceSuffix: 'crp' },
        resources: { domainSuffix: ['corp.internal'] },
      },
    ],
  } as unknown as ProfileDocument;
  const config = generateCoreConfig({
    profile,
    interfaces: { accessPoint: 'wlan0', uplinks: new Map([['uplink', 'wfwan0']]) },
    emitted: new Map([['corp', { target: 'outbounds' as const, object: { type: 'direct', bind_interface: 'wfvpncrp' } }]]),
    tunnelDns: new Map([['corp', { address: '10.122.0.1', viaInterface: 'corp', domainSuffix: ['corp.internal'] }]]),
    uplinkNetworks: ['192.168.77.0/24'],
  }) as unknown as { dns: { servers: Server[] } };
  return config.dns.servers;
}

const byTag = (list: Server[], tag: string) => list.find((entry) => entry.tag === tag);

test('the resolver unmatched names use is reached over TCP, through the selector', () => {
  const tunnel = byTag(servers('auto'), CORE_TAGS.dnsTunnel);
  assert.equal(tunnel?.type, 'tcp');
  assert.equal(tunnel?.detour, CORE_TAGS.selector);
});

test('a literal direct resolver is TCP and has no detour, which the core would refuse to start with', () => {
  const direct = byTag(servers('9.9.9.9'), CORE_TAGS.dnsDirect);
  assert.deepEqual(direct, { type: 'tcp', tag: CORE_TAGS.dnsDirect, server: '9.9.9.9' });
});

test('"auto" still follows the uplink, and a tunnel\'s own resolver is left on UDP', () => {
  const list = servers('auto');
  assert.deepEqual(byTag(list, CORE_TAGS.dnsDirect), { type: 'local', tag: CORE_TAGS.dnsDirect });
  // Not measured to lose anything inside a tunnel (0 of 15 through `corp`), and a corporate resolver
  // is not promised to answer TCP. Changing it would be a guess.
  assert.equal(byTag(list, tunnelDnsTag('corp'))?.type, 'udp');
});

test('a direct rule over a set stated to hold domains resolves those names directly, and no other set does', () => {
  const base = emptyProfile({ name: 'Bench' }) as unknown as ProfileDocument;
  const profile = {
    ...base,
    routing: {
      rules: [
        { kind: 'ruleSet', sets: ['names', 'addresses', 'unstated'], action: { outbound: 'direct' } },
        { kind: 'ruleSet', sets: ['addresses'], action: { outbound: 'direct' } },
      ],
      ruleSets: [
        { tag: 'names', type: 'remote', url: 'https://example.invalid/n.srs', contents: 'domains' },
        { tag: 'addresses', type: 'remote', url: 'https://example.invalid/a.srs', contents: 'addresses' },
        { tag: 'unstated', type: 'remote', url: 'https://example.invalid/u.srs' },
      ],
    },
  } as unknown as ProfileDocument;
  const config = generateCoreConfig({
    profile,
    interfaces: { accessPoint: 'wlan0', uplinks: new Map([['uplink', 'wfwan0']]) },
    emitted: new Map(),
    tunnelDns: new Map(),
    uplinkNetworks: ['192.168.77.0/24'],
  }) as unknown as { dns: { rules: Record<string, unknown>[] } };
  const withSets = config.dns.rules.filter((rule) => 'rule_set' in rule);
  // An address set here would put every query in front of the direct resolver first.
  assert.deepEqual(withSets, [{ rule_set: ['names'], server: CORE_TAGS.dnsDirect }]);
});

/*
 * A second resolver for tunnelled names (docs/13, H2). Bench board, 2026-12-10: every foreign name went
 * unanswered for about a minute, twice, while the tunnel carried traffic — one resolver, one connection.
 */
type DnsRule = Record<string, unknown>;

function dnsOf(also?: string): { servers: Server[]; rules: DnsRule[]; final: string } {
  const base = emptyProfile({ name: 'Bench' }) as unknown as ProfileDocument;
  const profile = {
    ...base,
    dns: { ...base.dns, ...(also === undefined ? {} : { overTunnelAlso: also }) },
    routing: { ...base.routing, rules: [{ kind: 'domainSuffix', suffixes: ['ru'], action: { outbound: 'direct' } }] },
  } as unknown as ProfileDocument;
  const config = generateCoreConfig({
    profile,
    interfaces: { accessPoint: 'wlan0', uplinks: new Map([['uplink', 'wfwan0']]) },
    emitted: new Map(),
    tunnelDns: new Map(),
    uplinkNetworks: ['192.168.77.0/24'],
  }) as unknown as { dns: { servers: Server[]; rules: DnsRule[]; final: string } };
  return config.dns;
}

test('without a second resolver nothing about the generated DNS changes', () => {
  const dns = dnsOf();
  assert.equal(byTag(dns.servers, CORE_TAGS.dnsTunnelAlso), undefined);
  assert.equal(dns.rules.some((rule) => 'action' in rule || 'match_response' in rule), false);
  assert.equal(dns.final, CORE_TAGS.dnsTunnel);
});

test('a second resolver is its own server over TCP through the selector', () => {
  const also = byTag(dnsOf('8.8.8.8').servers, CORE_TAGS.dnsTunnelAlso);
  assert.deepEqual(also, { type: 'tcp', tag: CORE_TAGS.dnsTunnelAlso, server: '8.8.8.8', detour: CORE_TAGS.selector });
});

test('both are asked at once and the first answer wins, after every rule that claims a name', () => {
  const dns = dnsOf('8.8.8.8');
  const tail = dns.rules.slice(-4);
  assert.deepEqual(
    tail.map((rule) => [rule['action'], rule['server'] ?? rule['match_response'], rule['race'] ?? null]),
    [
      ['evaluate', CORE_TAGS.dnsTunnel, null],
      ['evaluate', CORE_TAGS.dnsTunnelAlso, null],
      ['respond', tail[0]!['tag'], true],
      ['respond', tail[1]!['tag'], true],
    ],
  );
  assert.notEqual(tail[0]!['tag'], tail[1]!['tag']);
  // Bounded, so that with both silent the query still reaches `final` while a client is waiting.
  assert.equal(tail[0]!['timeout'], '3s');
  assert.equal(tail[1]!['timeout'], '3s');
  // The rule that keeps direct names on the direct resolver is above the race, or the race would answer them.
  const direct = dns.rules.findIndex((rule) => rule['server'] === CORE_TAGS.dnsDirect);
  assert.ok(direct >= 0 && direct < dns.rules.length - 4);
  assert.equal(dns.final, CORE_TAGS.dnsTunnel);
});

test('the same address given twice is one resolver, not a race against itself', () => {
  const base = emptyProfile({ name: 'Bench' });
  const dns = dnsOf(base.dns.overTunnel);
  assert.equal(byTag(dns.servers, CORE_TAGS.dnsTunnelAlso), undefined);
  assert.equal(dns.rules.some((rule) => 'action' in rule), false);
});
