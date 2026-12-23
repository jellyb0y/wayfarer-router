# Signing in to a network that asks for it

## The question

A public network often lets nothing through until somebody opens its page and enters a phone number or a
code. Behind this device nobody is ever shown that page: every client's traffic goes into the tunnel, and
the tunnel cannot connect until the sign-in is done.

The network sees one device, this one, because clients leave translated to its address. So one sign-in,
from any client, is enough for all of them.

## What was built (2026-12-23)

`core/captive-portal.ts` decides, `platform/portal.ts` acts, `/api/portal` and the *Network sign-in* card on
Status are where a person meets it.

1. **Finding it.** A plain HTTP request whose answer is known (an empty 204) goes over the uplink, with the
   uplink's own resolvers. A redirect, a page or a 511 is the network speaking. While names resolve for
   clients through the tunnel nothing is asked, because the request leaves outside the tunnel.
2. **Opening a way.** When a person presses *Sign in*, the device that pressed it, and only that one, may
   reach the addresses of the sign-in page past the tunnel, for ten minutes at most.
3. **Names.** That client's UDP queries are redirected to a relay which resolves the page's names through
   the uplink and refuses all others. The refused ones are listed, those the page itself mentions first, and
   a person allows what the page turns out to need.
4. **Closing.** The device asks its question every three seconds. The 204 closes the way and wakes the
   tunnel watchdog. So do ten minutes, an apply, a change of uplink, and *Stop*.

### How the way is made

| Part | Where | Lifetime |
|---|---|---|
| sets `portal_client`, `portal_addresses`, and the rules that refer to them | the generated ruleset, always | the sets are empty except during a sign-in |
| elements of those sets | added by the daemon with a timeout | the kernel removes them, daemon or no daemon |
| mark `0x1e8`, policy rule 8500, table 8500 | added when a sign-in opens | removed on closing; consulted by nothing once no packet is marked |

Table 8500 holds only the uplink's routes. Sign-in pages often live in private space, and in the main table
a tunnel's network can claim the same address first.

**A device updated to this version needs one apply** before a sign-in can be opened: the sets are part of the
ruleset. Until then opening is refused with a message that says so.

## Why not the alternatives

* **Showing the page inside the panel**, with the device fetching it: every link, form, cookie and
  script-built address has to be rewritten to the panel's own, which breaks pages with a captcha or an outside
  login; the network's code would run on the origin that holds the panel's session; and what a person types on
  an HTTPS page would pass through the device in the clear.
* **Letting the client out entirely** for ten minutes: a phone then sends its mail, messengers and push
  channels over a network chosen by nobody.
* **Adding the page's outside names by itself**: the network writes that page, so the network would be
  choosing what leaves the tunnel.

## What it does not do

* An address can serve many sites. A page behind a large front opens the way to the other sites on the same
  address, for a client that already knows the address.
* A client that resolves names over HTTPS or TLS by its own choice does not use the relay. The names of the
  page are resolved when the way opens, so the page still loads; names allowed later are resolved then too.
* Only UDP queries are redirected. A query retried over TCP goes the ordinary way and is not answered.
* The device's own request takes the main table. If a tunnel's network covers the page's address, the page is
  still found and opened, from the network's first redirect, but what the page mentions is not read.
* If the page is inside the network this device serves, opening is refused: that network has to change.
* It does not pop up on a phone by itself. A phone's own check still goes into the tunnel.

## Trap: a set with a timeout can take the kernel down

Measured 2026-12-23 on the stand below, in a virtual machine on arm64 with Linux 6.12.5: with `flags timeout`
the kernel panicked in `nft_rhash_gc`, the collector of expired elements, and took the machine with it. It is
an unaligned access inside the kernel (`ESR 0x96000021`), fixed in 6.12.9 by upstream commit `542ed8145e6f`.
The bench board runs 6.18.49, whose source carries the fix.

The sets are declared `flags interval, timeout` instead. There are no ranges in them; `interval` selects the
kernel's tree, whose elements are aligned in every version read (6.12.5, 6.12.20, 6.18). The same stand on the
same 6.12.5 then ran to the end.

## What was tested, and what was not

* `test/captive-portal.test.ts`, `test/dns-message.test.ts`, `test/portal-routes.test.ts`: the decisions,
  against a network that exists only in the test.
* `test/netns/captive-portal.sh`: the shipped generator, platform layer and watcher on a real kernel, with a
  public network, this device and two clients in namespaces of their own. Run 2026-12-23 with nftables 1.1.3:
  nine steps passed, among them that the second client reaches nothing, that the first reaches nothing but
  the page, and that the way closes with nobody left to close it. It needs Docker and is not part of `test`.

* The bench board, 2026-12-23 02:53 MSK, on an ordinary network: applying replaced the ruleset and restarted
  `wf-firewall.service`, nothing else; traffic through the tunnel, direct and to one resource tunnel answered
  before and after. `POST /api/portal/open` reached `cp.cloudflare.com` over `end0`, answered 409
  `nothing_to_sign_in_to`, and left no element, rule or table.

**Not tested: a real sign-in on a public network, a real phone, and a sign-in with the proxy core running.** On the stand the
core is represented by its policy rules and an interface that goes nowhere. That the tunnel reconnects by
itself after a sign-in is therefore an assumption.
