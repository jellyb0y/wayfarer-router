# 19. Main path stalls: the open connections stop receiving while the member still answers

Status: under investigation. This records what was measured, not a conclusion.

## Symptom

From 2026-11-11 the owner reported that, every one to two hours, websites and Telegram on the
access point stop loading for up to a minute, then all come back at once. The bench board's active
profile sends everything through the subscription group `cryptocat` (a sing-box feed): the selector
chooses the urltest `cryptocat-20` (Poland, automatic), whose members are two VLESS REALITY and two
Hysteria2 outbounds.

## What was measured

**The VLESS members do not work.** On 2026-11-11 all four VLESS members of the feed (`cryptocat-7`,
`-9`, `-13`, `-15`) failed every URL test; a fetch through `cryptocat-7` from a separate sing-box
1.14.0 instance failed with `reality verification failed` while TCP 443 on the server was open. The
group refreshes from its feed and reports no change, so the keys in the configuration are the feed's.
In practice each urltest has only its two Hysteria2 members to choose from.

**The uplink and the board are not the cause.** During the hangs on 2026-11-13 at ~15:17 and ~15:36
the home gateway, 77.88.8.8, 1.1.1.1 and both Hysteria2 servers answered ICMP with 0 % loss in
3-5 ms; no service had restarted (`NRestarts=0`, core running since 2026-11-10); the kernel,
networkd and the core logged nothing relevant.

**The radio was not the cause.** `wayfarer-radio-blackbox` (one sample a second) shows, for the
15:17 hang, every client still transmitting (stations' inactivity stayed under a few seconds, the
radio kept receiving 5-50 packets/s) while what the board sent to clients fell from 80-280
packets/s to 3-30 packets/s between 15:16:20 and 15:17:45, followed at 15:17:50 by a burst of 1877
packets/s sent and 1116 received — the "comes back all at once" the owner sees.

**The open connections through one member stopped receiving; the member still answered tests.**
During the 15:36 hang, the core's connection table (`/connections`, ~40 connections through
`cryptocat-8`) gained 31 KB uploaded and 0.2 KB downloaded between 15:35:59 and 15:36:02, and
nothing downloaded over ten seconds at 15:36:43-53. In the same seconds the urltest's own check
through `cryptocat-8` succeeded (261 ms at 15:36:02), so the feed's urltest kept the member, and the
daemon's health check (every 30 s) reported nothing. A fetch through each Hysteria2 member from a
separate sing-box instance at 15:17:45-15:18:00 completed in under a second.

The per-outbound sums from `/connections` move when connections open and close, and there is no
baseline from a normal minute yet, so this is a strong indication, not a proof.

**The server stopped sending; the board kept asking (first recorded stall, 2026-11-14).** The path
recorder (below) at 13:43:21-13:44:44 MSK: traffic was on 213.171.25.107 (`cryptocat-10`) at
~977 KB/s in; from 13:43:23 the kernel counted 0.0-0.1 KB/s arriving from that server for 83 s while
the board kept sending it 0.6-4.2 KB/s (average 1.9 KB/s for the first 43 s). The uplink stayed up
throughout: the other server, 95.174.94.144, answered, and at 13:43:57 the feed's urltest moved the
traffic there (1.0-1.3 MB/s in within two seconds). That server, not the board, went silent; the
outage seen by clients was the ~34 s until the urltest noticed, the 60 s check interval being the
upper bound. In the same minute the daemon logged `cryptocat-6 failed its health check: nothing
answered` (13:43:47) and `collect-stg reads dead` (13:44:25), both carried by the same path.

**Correction.** The hourly summary at 13:45 reported "no stalls" for this window. The analysis
required more than 2 KB/s sent throughout, chosen after two false alarms where an idle server
exchanged ~0.3 KB/s keepalives both ways; this stall sent 0.6-4.2 KB/s and so slipped under it. The
signal that separates the two is what arrives, not what is sent: a stall is an incoming rate of
practically zero (< 0.15 KB/s) while something is still being sent, and keepalives answer. Windows
analysed under the old rule (2026-11-13 16:36 to 2026-11-14 09:42) were overwritten by the ring and
cannot be rechecked.

**A separate outage on the radio, not the tunnel.** 2026-11-14 01:49-01:55 MSK: the access point went
silent (5 clients listed, 0 packets received in 60 s); the radio watch restarted hostapd at 01:50:49,
that did not help, it rebound the USB radio from `mt7921u` at 01:52:49, and frames moved again at
01:55:16. The recorder's archive is `/var/lib/wayfarer/blackbox/20261114T014931-silent.tgz`. After
the rebind the radio is `phy7`, while the generated hostapd file still says `# Radio: phy6`, so the
daemon has reported `config_diverged` for that file since 02:07:33 — the known false drift after a
driver reload (docs/18).

## 2026-12-10: a second kind of outage — the foreign resolver stops answering, the tunnel does not

Measured from a client on the access point, one sample every two seconds, 20:16-00:00 MSK (about
6600 samples): a DNS query for a never-seen foreign name, one for a never-seen `.ru` name, a new TLS
connection to 1.1.1.1:443 through the tunnel, and a request on one long-lived connection through it.

* **Twice the foreign name got no answer for about a minute while the tunnel carried traffic.**
  ~20:10:45-20:12:00 (seen by hand: `www.gstatic.com`, `example.com`, `telegram.org` timed out,
  `github.com` took 2763 ms, `ya.ru` 6 ms) and 21:23:21-21:24:25 (14 consecutive timeouts of 4 s). In
  the second one, in the same seconds, every new connection to 1.1.1.1:443 completed in 165-230 ms and
  the long-lived one answered in 73-79 ms; `.ru` names resolved in 10-16 ms. During the first, the
  kernel counted megabytes arriving from the member in use (3.4 MB in the second 20:11:19).
* The first episode began about 40 s after a scan that opened 40 extra Hysteria 2 sessions with the
  feed's credentials, so it may have been caused by the measurement. The second had no such cause.
* The core, logging at `warn`, wrote nothing in either. The error text is **not known**: the debug tap
  was not running during the second episode (see the trap below), and no episode occurred in the
  2.5 hours it ran afterwards.
* **Nothing else failed in that window**: the long-lived connection was never dropped; of ~6600 new
  connections to each of two destinations, none to 1.1.1.1 and three to `dns.google` timed out.
  The stall described above (a member silent on open connections) was not seen on this evening.
* Single timeouts are not shared between resolvers. Through a separate core instance dialling the
  same two servers, TCP queries every 3 s to 1.1.1.1, 1.0.0.1, 8.8.8.8 and 9.9.9.9 (21:27-00:00,
  3065 rounds): at 21:38:24 8.8.8.8 and 9.9.9.9 timed out through one member while both Cloudflare
  addresses answered in 77 ms; at 23:55:21 1.1.1.1 and 8.8.8.8 timed out through the other while
  1.0.0.1 answered in 71 ms. No round lost all four.

What that says about the design: every foreign name depends on one resolver address (`dns.overTunnel`,
1.1.1.1) asked over TCP through the tunnel, and the access point's dnsmasq keeps no cache by design, so
a minute without that resolver is a minute in which nothing new opens although every open connection
works. To a person this is indistinguishable from the tunnel being down.

**The port-hopping range holds no dead port.** Each Hysteria 2 member hops over 20 UDP ports every
30 s (the core's default `hop_interval`). 2026-12-10 20:09:38-20:10:02: a fetch through each of
18020-18039 on both servers, three rounds, 120 of 120 answered in 0.19-0.42 s.

## 2026-12-10 02:53-09:21: both servers unreachable, nothing left to fall back to

`cryptocat-1`, `-6` and `-11` read "nothing answered" from 02:53; the egress went to `block` at
02:57:54 and came back at 09:21:40. The uplink was up (`intra` and `oddscp` never read dead). Client
devices that dial the same servers themselves were refused too: the core logged 33 378 timeouts to
95.174.94.144:443 and 1085 to 176.108.254.151:443 on `direct` between 05:45 and 09:10 (the journal
holds nothing earlier). Both of the feed's servers were unreachable from this uplink at once; the
profile has no path that does not depend on them.

## 2026-12-11: what the instruments built for this recorded on their first morning

**A member's whole session went silent for about 15 s and was rebuilt (10:55:36-10:55:53).** A separate
core instance dialling the same two servers asked four public resolvers through each member every few
seconds, on fresh connections and on one held connection. Through the member on 176.108.254.151: the
last answers at 10:55:34 (63-113 ms); every fresh query unanswered in the rounds logged 10:55:44 and
10:55:49 (4 s timeouts); the held connection first timed out and was then closed from the far side; at
10:55:53 all four fresh queries answered in 3036-3037 ms — the same figure four times, one wait shared
by all of them — and from 10:55:54 in 69-115 ms. Through the member on 95.174.94.144, in the same
seconds, every query answered in 67-130 ms. The device's own traffic was on that second member, so no
client saw it. This is the stall of 2026-11-14 at a quarter of its length, and it ended by the session
being replaced, not by the server resuming on the old one. Why the session died is not known; a
per-port counter was started afterwards to see whether the next one begins at a port hop.

**The core's choice of member already follows the watchdog's probes, not only the feed's interval.**
Read from the core's source (sing-box 1.14.0, `experimental/clashapi/proxies.go`): a delay test of one
outbound through the control interface stores its result — or deletes it when the test fails — and
then makes every `urltest` group that holds the outbound re-choose at once. The watchdog tests every
member four times a round, every 30 s. So a member that fails one of those probes is left by its
`urltest` at that moment, whatever interval the feed asked for; the "trap" recorded below is the same
mechanism seen from outside.

**The stall watch's first event was a false one, and the rule was corrected.** At 11:14:18, twelve
minutes after it first ran, it recorded `egress.one-way` for the feed's UDP member: three UDP flows had
sent and received nothing for 5 s while a request through the member answered in 210 ms. A UDP flow
nobody answers is ordinary and says nothing about the member; only TCP connections count as senders
now. Nothing had been moved or closed — a member that answers a new request is never acted on.

**And its second was false too, for another reason.** At 13:32:40 it recorded four TCP connections
sending into silence through a member that a request then crossed in 217 ms. Read from the core's
connection table seconds later: the connections with nothing received were to 82.22.50.101:51060 —
this daemon's own health probes of another group's member, whose server has not answered since
November, dialled through this group — on a member the feed's `urltest` had moved to seconds before,
which so far carried little else. One destination that does not answer is that destination's fault,
so senders are now counted by destination: three different ones, not three connections.

**A third, at 15:35:47, and what was changed for it.** Three destinations sent and nothing arrived for
9 s through a member the feed's `urltest` had moved to a minute before; a request crossed it in 208 ms,
and the core's connection table half a minute later showed megabytes arriving through it. A member that
carries little can be quiet for 9 s. The watch never acted on any of the three — a member that answers
a request is left alone — but each was a line in the ring saying something was wrong. `egress.one-way`
is now written only when it is judged twice in a row with nothing arriving in between, which is at
least 30 s of it.

## 2026-12-11: two resolvers asked at once (H2), and what was measured to choose it

**The decision.** `dns.overTunnelAlso` is an optional second resolver for tunnelled names. With it the
core asks both at the same time, each over a connection of its own, and uses the first answer — the
core's own `evaluate` / `respond` rules with `race` (sing-box 1.14.0), written after every rule that
claims a name. On the bench board it is `8.8.8.8` beside `1.1.1.1`, applied at 11:36:02
(transaction `3b5901f9d98eb9f0`).

**Measured before it was built**, on a separate instance of the same core through one Hysteria 2
member (11:28), with a port where nothing answers standing in for a silent resolver:

| the two resolvers | time to an answer |
|---|---|
| both answer | 77-114 ms |
| the first is silent | 100-123 ms |
| the second is silent | 74 ms |
| both silent, default timeout | 13.1 s — the race gives up at 10 s and `final` answers |
| both silent, `timeout: 3s` on each | 3.1 s |
| one resolver, no race, silent | no answer in 25 s |

So each raced query is given 3 s, and `final` is a third attempt.

**Measured after, on the running core** (11:37, one minute of its debug log): 120 answers, 116 from the
first resolver's rule and 4 from the second's. Both paths are in use.

**The two addresses are two operators through this tunnel, not one.** Asked for
`o-o.myaddr.l.google.com` (the resolver's own address as the authoritative server sees it) on port 53
through each member: 1.1.1.1 answered from Cloudflare's network, 8.8.8.8 from Google's, 9.9.9.9 from
Quad9's; 192.0.2.1 and 203.0.113.7, where no resolver exists, were refused in 3-14 ms. The exit does
not intercept port 53.

**Why the alternatives lost.**

* *A second address tried after the first fails.* The core's DNS router does not fall to the next rule
  when an exchange fails (measured 2026-09-24), and a client has given up long before a 10 s timeout.
* *Another transport for the one resolver.* On the side instance, 415 rounds (11:17-11:37) through each
  of two members: `tcp`, `udp` and `https` to 1.1.1.1 all had medians of 63-75 ms and none took a
  second, so in ordinary running nothing separates them, and none was seen in an episode yet. Changing
  the transport on that evidence would be a guess; the race does not depend on which of them is at
  fault.
* *8.8.8.8 alone.* Over `tcp` in this core it is the worst single choice measured: 28 of 830 queries
  took 1.1-3.3 s (p99 2.45 s), nearly always for both members in the same second. It closes a TCP connection
  about 2 s after answering (measured the same morning), and the core's reused connection keeps
  running into that. Inside a race this costs nothing while 1.1.1.1 answers.

**What this corrects in the reasoning above.** The core logs `dns: exchange failed … context deadline
exceeded` at error level when a resolver does not answer in 10 s (seen in the side instance). On
2026-12-10 its journal, which shows errors, held **no** such line in either episode. So in those
minutes the answers were not absent for 10 s; they were later than the 3-4 s a client waits —
`github.com` at 2763 ms in the first episode is one of them. "Silent" in the sections above means
silent to a client. That fits one shared connection being slow rather than dead, and does not prove it.

## 2026-12-11 afternoon: what a steady load showed, and what it ruled out

All of this is from a separate instance of the same core on the bench board, with one DNS inbound per
pair of member and transport, so that a slow answer can be laid to a server and a transport. The two
members used are `cryptocat-10` (through 176.108.254.151) and `cryptocat-8` (through 95.174.94.144).

**One server degraded for about three minutes; the other did not (14:19:42 to about 14:23).** Through
`cryptocat-10` every path was hit at once and sporadically: 9 of 110 queries over a fresh connection
failed, and the reused `tcp`, `udp` and `https` paths to 1.1.1.1 lost 4, 3 and 3. Through
`cryptocat-8` nothing failed in the same minutes. The daemon's own probe recorded `cryptocat-10` at
75 % loss at 14:20:50. A fault that takes every transport on one server and none on the other is in
that server's session, not in the resolver and not in one shared connection.

**The exit does not limit fresh connections to port 53.** 15:51, through `cryptocat-8`: 1250 queries,
each over its own connection, at up to 60 a second. All answered; median 75 ms. The hypothesis that
late answers come from a limit on new port-53 connections is refuted.

**Under a steady load the late answers are on one server and one transport.** 15:53-16:19, five
queries a second to each of four inbounds, 8051 queries each:

| member | transport to 1.1.1.1 | answers taking 1 s or more | unanswered |
|---|---|---|---|
| `cryptocat-10` | `tcp` | 31, in bursts of up to 6 | 0 |
| `cryptocat-10` | `https` | 2 | 0 |
| `cryptocat-8` | `tcp` | 0 | 0 |
| `cryptocat-8` | `https` | 0 | 0 |

Bursts on `tcp` and almost nothing on `https` over the same session fit queries queued behind one
another on the core's single pipelined connection when the session hesitates. That reading is an
assumption: 26 minutes, one afternoon, no episode a client noticed in that window.

**Slow answers are not confined to the tunnel.** Seen in the main core's debug log the same afternoon:
`api.music.yandex.net` through the local resolver took 6-9 s at 14:13:24, and `wplan.office.lan`
through the office resolver up to 8.6 s at 14:30:28. Identical queries in flight are answered
together, so one late answer shows as several. Neither was looked into further.

**What is still not established.** No episode of the 2026-12-10 kind — foreign names unanswered to
clients while connections work — has happened since the instruments were in place (`client-names`
from 11:02, the race from 11:36). The three readings (one shared connection slow, port 53 treated
differently at the exit, a fault inside the core) are therefore not separated by measurement; the
second has lost its two concrete forms (interception: the exit's address as seen by the resolvers is
the resolvers' own network; rate limit: above). For the same reason `resolver.silent` and
`egress.stall-moved` have not yet been written by a real event on the board.

## 2026-12-15 to 2026-12-17: the first real events, and one episode taken apart

**Both observers wrote real events.** Read from the bench board's ring on 2026-12-17 16:05 (it reached
back to 2026-12-15 10:44 MSK): 15 pairs of `resolver.silent` / `resolver.answering`, the silence lasting
10-30 s each, and 9 `egress.stall-moved` (connections to 3-9 destinations through `cryptocat-8` sent,
none received for 5-9 s, a request through it failed, the group moved). Several pairs sit within a
minute of a stall event (2026-12-15 16:04-16:05, 20:53, 21:32 MSK). On 2026-12-17 there were four
silences between 15:45 and 15:59 (30, 25, 10 and 30 s), the owner reporting the fault at the same
time, and no stall event.

**The race does not cover this kind of silence, and was not expected to.** In those minutes the core's
journal held bursts of `dns: exchange failed … context deadline exceeded` (144 lines in 15:46, 150 in
15:58), none of them for a name answered by the local resolver. Both tunnelled resolvers leave through
the same member, so when the member's session stops, both stop. On 2026-12-10 the journal had no such
line; these are answers that never came, not late ones.

**One episode recorded second by second (2026-12-17 16:46:48-16:46:57), selected member
`cryptocat-8` through 95.174.94.144:**

* The running core: connections through `cryptocat-8` received nothing for three seconds
  (16:46:48-50) while sending, then received in some seconds and not in others until 16:46:57. The
  access point's resolver answered a never-seen name in 1047 ms at 16:46:50-52 and not at all in
  3 s at 16:46:53-56. Connections through `cryptocat-10` (the other server) and direct ones kept
  receiving throughout.
* A separate instance of the core, with its own session to the same server: its round of four
  queries through `cryptocat-8` (`tcp`, `udp`, `https` to 1.1.1.1, `tcp` to 8.8.8.8) that began at
  16:46:48 did not finish until 16:46:56. Through `cryptocat-10` every query in the same rounds took
  56-126 ms.

Two independent sessions to one server stalling in the same eight seconds, on every transport, with
the other server untouched: the fault is at that server or on the way to it. It is not one shared DNS
connection, not port 53 treated differently at the exit, and not something inside the running core.
This settles the question for the episodes with failed exchanges. It does not settle the two of
2026-12-10, where connections kept working and nothing was logged as failed; none of that kind has
been recorded since.

**Why the stall watch stayed quiet on 2026-12-17.** In the recorded episode the longest unbroken
silence was 3 s, under its 5 s threshold; the session came back in pieces. Names were unanswered for
longer than data was, which fits queries queued on one pipelined connection, and is not measured.

Not measured: whether the board's packets reach 95.174.94.144 during such seconds. A ping a second to
both servers was started at 16:50 to answer that on the next episode.

## 2026-12-17: what was changed after that episode

**The second resolver leaves through the other server.** The generated core configuration gives the
second resolver a selector of its own (`wf-dns-also`: the main selector, then the egress group's
members), and the daemon keeps it on a member beside the egress's that names another server address
and answered the last health round (`core/dns-spread.ts`). Measured on the bench board at 18:18, 8 s
after the core came back from the apply: egress on `cryptocat-8` (95.174.94.144), second resolver moved
to `cryptocat-10` (176.108.254.151), event `resolver.path-moved`. Not yet measured: an episode with
this in place.

Why the daemon chooses and not the generator: the generator cannot know which members answer. Two of
the four members beside the egress's on this board have failed every test for weeks, and a resolver
pinned to one of them would fail one branch of every query and fill the core's rate-limited journal.
Why only members offered beside the egress's: in a feed's layout those are its alternatives for one
purpose; the group's other members leave in another country, and a resolver there returns addresses
chosen for that country.

What it does not cover: with every alternative on one server, or none of them answering, both
resolvers share one path as before.

**The stall watch judges after 2 s of silence, not 5, and its test waits 2 s, not 3.** Counted from
the per-second record of 16:02-18:01 through the selected member (bytes, not destinations, so an upper
bound on what the watch would see): silence while sending lasted exactly 1 s 161 times, 2 s 17 times,
3 s 4 times, 4 s twice, 5 s or more 6 times. At 1 s the watch would test the member about once a
minute, and a test moves the feed's `urltest`; at 2 s about a tenth as often. What 2 s does to the
number of moves between the two servers is not measured yet.

## Trap: a transient unit named `wf-*` is stopped by the next apply

The daemon owns the `wf-` prefix. A measurement started with `systemd-run --unit=wf-port-probe` was
reported as drift at 20:14:53 ("is running and the stored profile does not ask for it") and stopped by
the subscription refresh's apply at 20:24:40, silently from the measurement's point of view. Name
temporary units anything else (`tmp-…`). Related: `/run` is mounted `noexec`, so a script kept there is
run through its interpreter.

## Open question

Does the Hysteria2 server stop sending on the existing session, or does the board stop delivering
what arrives? Only a per-server packet counter in the kernel separates the two.

## The recorder

`deploy/bench/wayfarer-path-recorder start [hours]` runs a transient unit that stops itself (24 h by
default) and records, every two seconds, into `/run/wayfarer-path-recorder` (memory, a two-file ring
of 3600 lines each, about two hours): the uplink's counters, the core's totals and per-outbound sums,
and an nftables counter per tunnel server in each direction. Its table only counts — every chain's
policy is accept and no rule has a verdict — and is removed when the unit stops. `show [lines]`
prints the ring; `stop` stops it. When the period runs out, systemd reports the unit as `failed`
(`RuntimeMaxSec` ends it as a timeout): that is the planned end, not a crash. Measured 2026-11-14
16:36: unit `failed`, its nftables table gone, the ring still readable under `/run` until reboot.

Measured cost on the bench board, 2026-11-13: 2.96 s of CPU over the first 30 s (about 10 % of one of
four cores), 12 KB in `/run` after 30 s; nothing is written to the card or the journal.

## Trap: a delay test moves the urltest

The core's `GET /proxies/<name>/delay` writes its result into the same history the feed's urltest
groups choose from. Observed 2026-11-12: a two-hour probe that called it for the members every two
seconds was followed by 21 switches of `cryptocat-20` between `cryptocat-8` and `cryptocat-10`, and a
probe that timed out at 11:52:04 was followed at once by a switch. That the history is shared is
inferred from this, not read from sing-box's source. Anything that observes the path reads
`/connections` and `/proxies` only.
