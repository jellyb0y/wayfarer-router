/**
 * A group whose members connect through another tunnel or group (`Group.via`).
 *
 * Asked for on 2026-11-19: the owner wanted a group to connect over another tunnel, as an OpenVPN tunnel
 * already could with `config.via`. The value space and the refusals are the OpenVPN field's; what differs
 * is how each kind of member is chained — `detour` for an outbound the core runs, the core's loopback
 * listener plus Xray's `dialerProxy` for a member the external client runs.
 */
import { strict as assert } from 'node:assert';
import test from 'node:test';
import { CORE_TAGS, emptyProfile, type ProfileDocument } from '@wayfarer/schemas';
import { emitTunnels } from '../src/core/emit.ts';
import { generateCoreConfig } from '../src/core/generate/core-config.ts';
import { withMembersAsTunnels } from '../src/core/groups.ts';
import { checkInvariants } from '../src/core/invariants.ts';

function openvpn(id: string, config: Record<string, unknown> = {}) {
  return {
    id,
    name: id,
    enabled: true,
    onUnavailable: 'block',
    protocol: 'openvpn',
    config: { profile: 'client\n', interfaceSuffix: id.slice(0, 6), ...config },
  };
}

const NATIVE = { server: '198.51.100.21', port: 443, id: 'a-placeholder-account', network: 'tcp', security: 'tls' };
// xhttp is carried only by the external client, so this member runs as `wf-socks@…`.
const EXTERNAL = { server: '198.51.100.22', port: 443, id: 'a-placeholder-account', network: 'xhttp', security: 'tls', path: '/x' };
const HYSTERIA = { server: '198.51.100.23', port: 443, password: 'a-placeholder-password' };

function group(id: string, extra: Record<string, unknown> = {}, members: Record<string, unknown>[] = []) {
  return {
    id,
    name: id,
    enabled: true,
    url: 'https://feed.example/sub/placeholder',
    refreshHours: 1,
    onUnavailable: 'block',
    members,
    ...extra,
  };
}

function member(id: string, protocol: 'vless' | 'hysteria2', config: Record<string, unknown>) {
  return { id, name: id, node: `${protocol}://${String(config['server'])}`, protocol, config };
}

function profileOf(tunnels: unknown[], groups: unknown[], egress?: string): ProfileDocument {
  const base = emptyProfile();
  return { ...base, tunnels, groups, policy: { ...base.policy, ...(egress === undefined ? {} : { egress }) } } as unknown as ProfileDocument;
}

function viaFindings(tunnels: unknown[], groups: unknown[], egress?: string): { code: string; pointer: string }[] {
  return checkInvariants({
    profile: profileOf(tunnels, groups, egress) as never,
    bindings: new Map(),
    inventory: { interfaces: [], radios: [], binaries: [] } as never,
    facts: { foreignCores: [], interfaceClaims: [], managementInterfaces: [], binaries: [], uplinkNetworks: [] } as never,
  })
    .filter((finding) => finding.code.startsWith('tunnel_via'))
    .map((finding) => ({ code: finding.code, pointer: finding.pointer ?? '' }));
}

/* ── refusals ────────────────────────────────────────────────────────────────────────────── */

test('a group through the egress, or through an enabled tunnel or group: accepted', () => {
  assert.deepEqual(viaFindings([openvpn('hq')], [group('feed', { via: 'failover' })], 'hq'), []);
  assert.deepEqual(viaFindings([openvpn('hq')], [group('feed', { via: 'hq' })]), []);
  assert.deepEqual(viaFindings([], [group('outer'), group('feed', { via: 'outer' })]), []);
});

test('a group through something that is not there, or through itself, is refused on its field', () => {
  assert.deepEqual(viaFindings([], [group('feed', { via: 'nowhere' })]), [{ code: 'tunnel_via_unknown', pointer: '/groups/0/via' }]);
  assert.deepEqual(viaFindings([], [group('feed', { via: 'feed' })]), [{ code: 'tunnel_via_unknown', pointer: '/groups/0/via' }]);
});

test('a group through a tunnel that is turned off cannot connect', () => {
  assert.deepEqual(viaFindings([{ ...openvpn('hq'), enabled: false }], [group('feed', { via: 'hq' })]), [
    { code: 'tunnel_via_disabled', pointer: '/groups/0/via' },
  ]);
});

test('a group that is turned off is not checked: nothing of it runs', () => {
  assert.deepEqual(viaFindings([], [group('feed', { via: 'nowhere', enabled: false })]), []);
});

test('a group and a tunnel connecting through each other are a loop, reported on both', () => {
  assert.deepEqual(viaFindings([openvpn('hq', { via: 'feed' })], [group('feed', { via: 'hq' })]), [
    { code: 'tunnel_via_loop', pointer: '/tunnels/0/config/via' },
    { code: 'tunnel_via_loop', pointer: '/groups/0/via' },
  ]);
});

test('the group that is the egress, going through the egress, would carry its own members', () => {
  assert.deepEqual(viaFindings([], [group('feed', { via: 'failover' })], 'feed'), [{ code: 'tunnel_via_itself', pointer: '/groups/0/via' }]);
});

test('through the egress continues at the egress: a loop closed by the egress is found', () => {
  // `hq` is the egress and connects through `feed`; `feed` connects through the egress, which is `hq`.
  assert.deepEqual(viaFindings([openvpn('hq', { via: 'feed' })], [group('feed', { via: 'failover' })], 'hq'), [
    { code: 'tunnel_via_loop', pointer: '/tunnels/0/config/via' },
    { code: 'tunnel_via_loop', pointer: '/groups/0/via' },
  ]);
});

/* ── what each kind of member becomes ────────────────────────────────────────────────────── */

function emit(profile: ProfileDocument) {
  return emitTunnels({
    profile,
    core: { known: false, outboundTypes: new Set() },
    installed: new Set(['openvpn', 'xray', 'sing-box']),
    allocatedPorts: new Set(),
  });
}

const MEMBERS = [member('feed-1', 'vless', NATIVE), member('feed-2', 'vless', EXTERNAL), member('feed-3', 'vless', EXTERNAL), member('feed-4', 'hysteria2', HYSTERIA)];

test('without via, no member is chained: no detour, no listener, no dialer proxy', () => {
  const result = emit(profileOf([], [group('feed', {}, MEMBERS)]));
  assert.deepEqual(result.refusals, []);
  for (const [, emission] of result.emissions) {
    assert.equal(emission.object['detour'], undefined);
    assert.equal(emission.coreInbound, undefined);
    for (const file of emission.files ?? []) assert.doesNotMatch(file.content, /dialerProxy/);
  }
  assert.deepEqual(
    result.ports.map((claim) => claim.port),
    [10800, 10801],
  );
});

test('a member the core runs names the target as its detour; through the egress, that is the main selector', () => {
  const result = emit(profileOf([openvpn('hq')], [group('feed', { via: 'failover' }, MEMBERS), group('other', { via: 'hq' }, [member('other-1', 'vless', NATIVE)])]));
  assert.deepEqual(result.refusals, []);
  assert.equal(result.emissions.get('feed-1')?.object['detour'], CORE_TAGS.selector);
  assert.equal(result.emissions.get('feed-4')?.object['detour'], CORE_TAGS.selector);
  assert.equal(result.emissions.get('other-1')?.object['detour'], 'hq');
  // A native member opens nothing: the group with only one claims no port for a listener.
  assert.equal(result.ports.some((claim) => claim.pointer === '/groups/1/via'), false);
});

test('a member the external client runs dials through the core listener of its group, shared by its members', () => {
  const result = emit(profileOf([], [group('feed', { via: 'failover' }, MEMBERS)]));
  assert.deepEqual(result.refusals, []);
  const second = result.emissions.get('feed-2')!;
  const third = result.emissions.get('feed-3')!;

  // The listener is asked for after the member's own port, once for the group.
  assert.deepEqual(
    result.ports.map((claim) => [claim.port, claim.pointer]),
    [
      [10800, '/tunnels/1'],
      [10801, '/groups/0/via'],
      [10802, '/tunnels/2'],
    ],
  );
  const claim = { tag: 'wf-via-feed', port: 10801, outbound: CORE_TAGS.selector };
  assert.deepEqual(second.coreInbound, claim);
  assert.deepEqual(third.coreInbound, claim);
  // The core still reaches the member the ordinary way; only the client's own connection moves.
  assert.deepEqual(second.object, { type: 'socks', server: '127.0.0.1', server_port: 10800 });

  const config = JSON.parse(second.files!.find((file) => file.path.endsWith('/feed-2.json'))!.content) as {
    inbounds: { port: number }[];
    outbounds: { tag: string; protocol: string; streamSettings?: { sockopt?: unknown }; settings?: unknown }[];
  };
  assert.equal(config.inbounds[0]!.port, 10800);
  // `proxy` stays first, so it is still what the inbound's traffic leaves by.
  assert.deepEqual(
    config.outbounds.map((outbound) => outbound.tag),
    ['proxy', 'via'],
  );
  assert.deepEqual(config.outbounds[0]!.streamSettings?.sockopt, { dialerProxy: 'via' });
  assert.deepEqual(config.outbounds[1], { tag: 'via', protocol: 'socks', settings: { servers: [{ address: '127.0.0.1', port: 10801 }] } });
});

/* ── the core ────────────────────────────────────────────────────────────────────────────── */

test('the core opens one listener per group, however many members carry it, and routes it first', () => {
  const profile = profileOf([], [group('feed', { via: 'failover' }, MEMBERS)]);
  const { emissions } = emit(profile);
  const config = generateCoreConfig({
    // As the planner hands it: members expanded into the tunnel list (`core/groups.ts`).
    profile: withMembersAsTunnels(profile),
    interfaces: { accessPoint: 'wlan0', uplinks: new Map([['uplink', 'end0']]) },
    emitted: emissions,
    tunnelDns: new Map(),
    uplinkNetworks: ['192.168.1.0/24'],
  }) as unknown as { inbounds: Record<string, unknown>[]; outbounds: Record<string, unknown>[]; route: { rules: Record<string, unknown>[] } };

  assert.deepEqual(
    config.inbounds.filter((inbound) => String(inbound['tag']).startsWith('wf-via-')),
    [{ type: 'socks', tag: 'wf-via-feed', listen: '127.0.0.1', listen_port: 10801 }],
  );
  assert.deepEqual(config.route.rules[0], { inbound: ['wf-via-feed'], outbound: CORE_TAGS.selector });
  assert.equal(config.route.rules.filter((rule) => JSON.stringify(rule['inbound']) === '["wf-via-feed"]').length, 1);
  assert.equal(config.outbounds.find((outbound) => outbound['tag'] === 'feed-1')?.['detour'], CORE_TAGS.selector);
});
