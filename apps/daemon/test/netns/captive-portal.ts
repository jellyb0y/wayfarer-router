/**
 * The stand: a public network with a sign-in page, this device, and two clients, each in a namespace of
 * its own. Run by `captive-portal.sh`; everything the device does here is the shipped code.
 *
 *   c1, c2 ── lan0 [router] wan0 ── [public]: resolver, sign-in page, "internet"
 *
 * The router carries the proxy core's policy rules with a tunnel that goes nowhere, which is what a tunnel
 * that cannot connect looks like to a client. The page sits at an address one of the device's own tunnels
 * also claims, because that is the collision private space makes ordinary.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { emptyProfile, PORTAL_ROUTE_TABLE } from '@wayfarer/schemas';
import { watchCaptivePortal } from '../../src/core/captive-portal.ts';
import { answerWithout, readQuestion } from '../../src/core/dns-message.ts';
import { generateFirewall } from '../../src/core/generate/firewall.ts';
import { createObserverRegistry } from '../../src/core/observers.ts';
import { createNetReader } from '../../src/platform/net.ts';
import { createPortalDevice } from '../../src/platform/portal.ts';

const PORTAL = '10.200.0.5';
const NAMES: Record<string, string> = {
  'login.public.example': PORTAL,
  'cdn.example': '198.51.100.7',
  'mail.example': '203.0.113.9',
  'probe.example': '203.0.113.1',
};

const sh = (command: string): string => execFileSync('sh', ['-ec', command], { encoding: 'utf8' });
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/* ── the public network, in its own namespace and process ───────────────────────────────────── */

if (process.argv[2] === 'public') {
  const dns = createSocket('udp4');
  dns.on('message', (query, from) => {
    const question = readQuestion(query)!;
    const address = question.type === 1 ? NAMES[question.name] : undefined;
    let reply = answerWithout(query, question, 'empty');
    if (address !== undefined) {
      reply.writeUInt16BE(1, 6);
      reply = Buffer.concat([reply, Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 5, 0, 4, ...address.split('.').map(Number)])]);
    }
    dns.send(reply, from.port, from.address);
  });
  dns.bind(53, '192.168.77.1');
  // Everything a device that has not signed in asks for over HTTP lands here (see the redirect below).
  createServer((_request, response) => {
    response.writeHead(302, { location: 'http://login.public.example/start?session=1' }).end();
  }).listen(8081, '0.0.0.0');
  createServer((request, response) => {
    const from = request.socket.remoteAddress!.replace('::ffff:', '');
    if (request.headers.host === 'login.public.example' && request.method === 'POST') {
      sh(`nft add element inet gate signed_in { ${from} }`);
      response.end('welcome');
    } else if (request.headers.host === 'login.public.example') {
      response.end(`<link href="http://cdn.example/style.css"><form method="post">you are ${from}</form>`);
    } else if (request.url === '/generate_204') response.writeHead(204).end();
    else response.end(`page of ${request.headers.host ?? ''}`);
  }).listen(80, '0.0.0.0', () => console.log('ready'));
} else {
  await main();
}

async function main(): Promise<void> {
  sh(`
    ip netns add public; ip netns add c1; ip netns add c2
    ip link add wan0 type veth peer name up0 netns public
    ip addr add 192.168.77.2/24 dev wan0; ip link set wan0 up
    ip link add lan0 type bridge; ip addr add 10.44.0.1/24 dev lan0; ip link set lan0 up
    for n in 1 2; do
      ip link add v$n type veth peer name eth0 netns c$n; ip link set v$n master lan0 up
      ip -n c$n addr add 10.44.0.10$n/24 dev eth0; ip -n c$n link set eth0 up; ip -n c$n link set lo up
      ip -n c$n route add default via 10.44.0.1
      mkdir -p /etc/netns/c$n; echo 'nameserver 10.44.0.1
options timeout:1 attempts:1' > /etc/netns/c$n/resolv.conf
    done
    ip -n public addr add 192.168.77.1/24 dev up0; ip -n public link set up0 up; ip -n public link set lo up
    for a in ${PORTAL} 198.51.100.7 203.0.113.1 203.0.113.9; do ip -n public addr add $a/32 dev lo; done
    ip route add default via 192.168.77.1 dev wan0 metric 100
    echo 1 > /proc/sys/net/ipv4/ip_forward
    for f in /proc/sys/net/ipv4/conf/*/rp_filter; do echo 2 > $f; done

    # The core's capture, and a tunnel of ours claiming the page's address in the main table.
    ip link add tun0 type dummy; ip addr add 172.19.0.1/30 dev tun0; ip link set tun0 up
    ip link add wfvpnx type dummy; ip link set wfvpnx up; ip route add 10.200.0.0/16 dev wfvpnx
    ip route add default dev tun0 table 2022
    ip rule add iif lo uidrange 0-0 lookup main priority 8000
    ip rule add lookup 2022 suppress_prefixlength 0 priority 9001
    ip rule add not from all iif lo lookup 2022 priority 9003
    ip rule add to 10.44.0.0/24 lookup main priority 8999
    ip netns exec public nft -f - <<X
      table inet gate {
        set signed_in { type ipv4_addr; }
        chain pre { type nat hook prerouting priority dstnat; ip saddr != @signed_in ip daddr { 203.0.113.0/24 } tcp dport 80 redirect to :8081; }
      }
X
  `);
  mkdirSync('/tmp/links', { recursive: true });
  writeFileSync(`/tmp/links/${sh('cat /sys/class/net/wan0/ifindex').trim()}`, 'DNS=192.168.77.1\n');
  // The probe goes to the page by the device's own route, which the tunnel above must not take.
  sh('ip route add 10.200.0.5 via 192.168.77.1 dev wan0');

  const network = spawn('ip', ['netns', 'exec', 'public', process.execPath, '--experimental-strip-types', '--disable-warning=ExperimentalWarning', import.meta.filename, 'public'], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => network.stdout.once('data', resolve));

  const profile = emptyProfile();
  profile.network.cidr = '10.44.0.1/24';
  writeFileSync('/tmp/nftables.conf', generateFirewall({ profile, lanInterface: 'lan0', wanInterfaces: ['wan0'], managementPort: 8088, timePorts: [123], clientsGoThroughCore: true }));
  const loadFirewall = (): string => sh('nft -c -f /tmp/nftables.conf && nft -f /tmp/nftables.conf');
  loadFirewall();

  const device = createPortalDevice({ net: createNetReader('/usr/sbin/ip'), linksDirectory: '/tmp/links' });
  const events: string[] = [];
  let woken = 0;
  const portal = watchCaptivePortal({
    observers: createObserverRegistry(),
    device,
    target: () => ({ lan: '10.44.0.1/24', endpoints: ['http://probe.example/generate_204'], namesProveTunnel: true }),
    namesAnswer: () => false,
    applying: () => false,
    record: (event) => void events.push(event.kind),
    onSignedIn: () => void (woken += 1),
    start: false,
  });

  /** What a client gets, or `null` when it gets nothing. */
  const fetch = async (client: string, args: string): Promise<string | null> =>
    await new Promise((resolve) => {
      const child = spawn('ip', ['netns', 'exec', client, 'curl', '-sS', '-m', '2', ...args.split(' ')], { stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (chunk) => (out += String(chunk)));
      child.on('close', (code) => resolve(code === 0 ? out : null));
    });
  const MAIL_BY_ADDRESS = '-H Host:mail.example http://203.0.113.9/';
  const PAGE_BY_ADDRESS = `-H Host:login.public.example http://${PORTAL}/`;
  const all = async (...asks: [string, string][]): Promise<(string | null)[]> => await Promise.all(asks.map(([client, args]) => fetch(client, args)));
  let step = 0;
  const ok = (what: string): void => console.log(`ok ${String((step += 1))} - ${what}`);

  try {
    // By address and to the public range: what the guard and the capture must stop with no window open.
    assert.deepEqual(await all(['c1', 'http://login.public.example/'], ['c1', PAGE_BY_ADDRESS], ['c1', MAIL_BY_ADDRESS]), [null, null, null]);
    ok('before a sign-in a client reaches nothing past the tunnel');

    await portal.check();
    assert.equal(portal.view().state, 'sign-in', portal.view().detail);
    assert.equal(portal.view().signInUrl, 'http://login.public.example/start?session=1');
    ok('the device finds the sign-in page');

    const opened = await portal.open('10.44.0.101');
    assert.ok(opened.ok, JSON.stringify(opened));
    // Only the device's own copy of the route; the client's way must not lean on it.
    sh('ip route del 10.200.0.5 via 192.168.77.1 dev wan0');
    assert.match((await fetch('c1', 'http://login.public.example/start')) ?? 'nothing', /you are 192\.168\.77\.2</);
    ok('the client sees the page, as this device, though a tunnel claims the same network');

    const closedDoors = await all(
      ['c1', 'http://mail.example/'],
      ['c1', MAIL_BY_ADDRESS],
      ['c1', 'http://cdn.example/style.css'],
      ['c2', 'http://login.public.example/'],
      ['c2', PAGE_BY_ADDRESS],
    );
    assert.deepEqual(closedDoors, [null, null, null, null, null]);
    const refused = portal.view().window!.refused.map((entry) => `${entry.host}${entry.onPage ? ' (page)' : ''}`);
    assert.deepEqual(refused, ['cdn.example (page)', 'mail.example']);
    ok('nothing else opens for it, by name or by address, and nothing at all for the other client');

    assert.ok((await portal.allow('cdn.example')).ok);
    assert.equal(await fetch('c1', 'http://cdn.example/style.css'), 'page of cdn.example');
    ok('a name the page needs opens when a person allows it');

    loadFirewall();
    assert.equal(await fetch('c1', PAGE_BY_ADDRESS), null);
    sh('ip route add 10.200.0.5 via 192.168.77.1 dev wan0');
    await portal.check();
    assert.match((await fetch('c1', 'http://login.public.example/')) ?? 'nothing', /you are/);
    ok('a firewall reload closes the way, and the next look opens it again');

    assert.equal(await fetch('c1', '-d phone=1 http://login.public.example/'), 'welcome');
    await portal.check();
    assert.equal(portal.view().state, 'online', portal.view().detail);
    assert.equal(portal.view().window, null);
    assert.equal(woken, 1);
    assert.deepEqual(events, ['portal.found', 'portal.opened', 'portal.host-allowed', 'portal.closed', 'portal.signed-in']);
    ok('signing in is noticed');

    sh('ip route del 10.200.0.5 via 192.168.77.1 dev wan0');
    assert.deepEqual(await all(['c1', PAGE_BY_ADDRESS], ['c1', MAIL_BY_ADDRESS], ['c2', MAIL_BY_ADDRESS]), [null, null, null]);
    assert.doesNotMatch(sh('ip rule'), /^8500:/m);
    assert.equal(sh(`ip route show table ${String(PORTAL_ROUTE_TABLE)} 2>/dev/null || true`).trim(), '');
    assert.doesNotMatch(sh('nft list table inet wayfarer'), /elements/);
    ok('afterwards the way is gone: sets, rule and table, and the open internet with it');

    const uplink = await device.uplink();
    await device.open('10.44.0.101', uplink!, 3);
    await device.admit('10.44.0.101', ['203.0.113.9'], 3);
    assert.equal(await fetch('c1', MAIL_BY_ADDRESS), 'page of mail.example');
    await sleep(4_000);
    assert.equal(await fetch('c1', MAIL_BY_ADDRESS), null);
    await device.open('10.44.0.101', uplink!, 3);
    assert.equal(sh('ip rule').match(/^8500:/gm)?.length, 1);
    await device.close();
    ok('with nobody left to close it, the kernel does, and the next start leaves no duplicate');
  } finally {
    network.kill();
  }
  process.exit(0);
}
