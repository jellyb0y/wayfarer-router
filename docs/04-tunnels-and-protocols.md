# 4. Tunnels and protocols

> **Superseded in part, 2026-09-21.** The argument below — that a protocol should cost
> nothing here because the core describes itself — is sound about this repository and
> wrong about the person using the device. See
> [*What the owner actually met*](#what-the-owner-actually-met-2026-09-21) at the end of
> this document, and Epic E in [13-plan](13-plan.md). The analysis of the alternatives
> stands; the conclusion drawn from it does not.

This is the document to read if you read only one. Everything else is plumbing;
this is where the project either stays cheap to extend or turns into the thing it
was built to avoid.

## What the alternatives get wrong

Four mature projects were examined to see how they model protocol configuration.
The pattern is consistent and the cost is measurable.

**homeproxy** (LuCI, sing-box based) describes a node as one flat record with
protocol-prefixed fields — `hysteria_*`, `vmess_*`, `tuic_*` — and controls
visibility with about 130 `depends()` calls in a 1465-line view file. The
generator then builds a single flat object containing the fields of *all*
protocols and strips the empty ones, resolving name collisions such as `version`,
`uuid` and `password` with conditionals on the node type. The list of fields for a
protocol therefore lives in four or five places: the form, the client generator,
the server generator, and the subscription parser. Adding one protocol
(`anytls`) was a commit touching 5 files, +86/−5 lines.

**passwall2** does better on one axis: cores are pluggable by dropping a file into
a directory, and each core namespaces its options with a prefix, so core-specific
fields cannot collide. Protocol availability is gated on detected binary features
and versions. But generation is still imperative — a ~600-line `gen_outbound` with
40-plus `if protocol ==` branches, duplicated per core, plus a 2600-line
subscription parser.

**nikki** (mihomo based) has no protocol model at all, which is the strongest
counter-argument to hand-written forms. Its profile view is 90 lines: a
subscription URL and an upload button. The configuration is the provider's own
YAML, with user and generated layers merged over it. A profile is simply a
switchable unit: `file:<name>` or `subscription:<id>`.

**OpenClash** likewise: profiles are files, switching is a path change,
subscriptions go through an external converter, then merge, then validate, then
swap.

**podkop** supports four protocols with typed builders and, for everything else,
an escape hatch: paste a raw outbound JSON.

Two failure modes recur. The field list duplicated across three to five places,
and "skipping unsupported format" where a format is simply not modelled. Both are
symptoms of the same cause: **the project maintains its own description of
somebody else's schema.**

## The decision: do not maintain that description

`sing-box schema` emits a JSON Schema generated from the binary's own Go types,
including the build tags that binary was compiled with. Verified on the target
board:

```
$ sing-box schema | wc -c
444895
```

Draft 2020-12, **93** definitions, outbounds expressed as a `oneOf` discriminated by
`type`, with enums, defaults and numeric bounds. It also carries `x-tag-reference`
(171 occurrences), which marks the fields that reference another object's tag — enough
to render a tag picker without knowing anything about the protocol. Every branch
declares `additionalProperties: false`, so validation is strict rather than permissive.

Two corrections to an earlier revision of this paragraph, both measured on the 1.14.0
binary: the definition count is 93 and not 94, and **the union is not flat.** Its
`oneOf` has 20 entries, one of which is itself a `oneOf`; flattened it is 21 branches,
and `snell` occupies two of them, separated by a second `const`. The consequences for
the form resolver are in [08-ui.md](08-ui.md).

Consequences, and they are large:

* **A tunnel is stored as a sing-box outbound object, verbatim.** No prefixes, no
  translation layer. Generating the core configuration is assembly and validation,
  not transformation.
* **Protocol availability is discovered, not declared.** The schema comes from the
  installed binary, so a build without QUIC support simply does not offer
  Hysteria. This is what passwall2 achieves with hand-maintained version checks.
* **A protocol the core gains needs no code here.** It appears in the schema, the
  generic form renders it, validation accepts it.

The schema is fetched once per `(version, build tags)` pair and cached. It has two
gaps rather than one, and only the first was known when this was written:

* It contains **no `description` or `title` fields at all**, so labels and help text
  are ours. That is addressed by a metadata overlay, below, and it is a small,
  optional, per-field cost rather than a prerequisite.
* It contains **no `x-secret` annotations either**, so nothing in it says which fields
  are credentials. That one is not cosmetic: left alone, a VLESS `uuid` and a WireGuard
  `private_key` would be stored unwrapped and written into an export meant to be
  shared. The annotation is stamped on from the overlay *and* from a name rule that
  fails towards redaction — see [10-security.md](10-security.md).

The schema is treated as **input**, not as a fact. It comes from a binary, but a
malformed, cyclic or enormous one must fail the fetch cleanly rather than wedge the
daemon: there is a size ceiling checked before parsing, references are inlined with a
depth bound, and a remote `$ref` is refused rather than fetched — a schema that could
pull in a URL would turn a binary's output into a network request made by a root
daemon.

## Providers

> **Deleted, 2026-09-21.** The registry, the five provider ids and the `raw` escape hatch below
> no longer exist. Kept because the reasoning is what the catalogue was argued against; see
> [*What the deletion actually removed*](#what-the-deletion-actually-removed-and-one-thing-it-moved-2026-09-21).


A provider is needed only where a tunnel is *not* a plain sing-box outbound.
There are three such shapes, and they cover everything encountered so far.

```ts
interface TunnelProvider<Config = unknown> {
  id: string                    // "singbox-outbound" | "openvpn" | "external-socks" | "raw"
  title: string

  /** JSON Schema for `config`. For singbox-outbound this is the schema
   *  from the installed binary; for the others it is ours. */
  schema(ctx: SchemaContext): Promise<JSONSchema>

  /** Pure. Contributes to the desired state. No I/O, no side effects. */
  plan(cfg: Config, ctx: PlanContext): TunnelPlan

  /** Optional health probe, used by the policy watchdog and the status view. */
  probe?(cfg: Config, ctx: ProbeContext): Promise<TunnelHealth>

  /** Optional: what this provider needs installed, for capability reporting. */
  requires?(cfg: Config): BinaryRequirement[]
}

interface TunnelPlan {
  outbound: object              // goes into the core configuration
  files?: ManagedFile[]         // e.g. an OpenVPN profile, a client config
  units?: DesiredUnit[]         // e.g. wf-openvpn@hq
  interfaces?: string[]         // interfaces this tunnel will create
  dnsServer?: DnsServerSpec     // a resolver reachable only through this tunnel
}
```

### The three shapes

**1. `singbox-outbound`** — the core speaks the protocol natively. VLESS, VMess,
Trojan, Shadowsocks, Hysteria2, TUIC, SSH, AnyTLS and the rest.
`plan()` returns the stored object as the outbound and nothing else. Schema comes
from the binary. **Zero code per protocol.**

**1b. `singbox-endpoint`** — the same thing, into a different array.

An earlier revision of this document listed WireGuard among the protocols an *outbound* covers.
Measured on the bench board (1.14.0): `$defs/Outbound` flattens to 21 branches and **wireguard is
not among them**. It is an `Endpoint`, alongside `openconnect`, `openvpn-client`, `openvpn-server`
and `tailscale`, and endpoints go into `config.endpoints[]` rather than `config.outbounds[]`. The
wrong reasoning was reading "the core speaks it natively" as "the core configures it as an
outbound"; the core gained a second array for the protocols that create an interface of their own.

The zero-code argument is identical, so this is a second provider and not a second code path: same
schema source, same verbatim storage, different destination. Built now rather than later, because
retrofitting a destination into the emit path, the registry and every routing reference is exactly
how one shape becomes two.

Two constraints on it:

* **Only client-shaped endpoint types are offered as tunnels.** `openvpn-server` listens. An
  endpoint that listens is a different feature with different consequences — an open port on
  whatever network the device is plugged into — and mixing the two in one picker is how somebody
  turns a travel router into a server by accident. `wireguard` is curated; everything else stays
  reachable through `raw`, for anyone who knows what they are doing.
* **Endpoints create interfaces**, so the invariant checks that care about generated names and
  collisions have to see them too.

**2. `openvpn`** — an external daemon owns the tunnel; the core binds to the
interface it creates.

The measured build speaks this protocol natively, as the `openvpn-client` endpoint above, and the
managed external provider is still the supported path. That is a choice with a cost, so both halves
are stated.

The three behaviours this provider exists for all depend on the client's own control channel and its
script hooks: suppressing pulled routes, capturing the resolver address the peer pushes, and warning
when reset counts suggest a shared certificate. From inside the core none of them is available, and
losing the pushed-DNS capture specifically produces a tunnel that comes up and resolves nothing —
intermittently, depending on which gateway answered. Two further reasons: separate processes fail
independently, where a core restart bounces every tunnel at once; and build tags vary between builds,
so a device whose core lacks `with_openvpn` still works with the external provider. Portability of
the default matters more than one fewer process.

The native endpoint remains available to anyone who wants it. It lacks the pushed-DNS capture and the
certificate warning, and that is the trade rather than a prohibition.

```jsonc
outbound: { "type": "direct", "tag": "hq", "bind_interface": "tun-hq" }
units:    [ "wf-openvpn@hq" ]
files:    [ "/etc/wayfarer/openvpn/hq.conf", "…/hq.auth" ]
```

The same shape serves any daemon that produces an interface. The reason this works
at all is that a tunnel of any nature reduces to a tag; the routing engine and the
interface never learn what is inside.

Three details that are not optional, each a silent failure otherwise:

* The daemon must be started with pulled routes ignored. A server that pushes
  `redirect-gateway` will take over the default route, and several tunnels will
  then fight over it; a server that pushes `192.168.0.0/16` will capture the
  management network and the device becomes unreachable. Routing decisions belong
  to the core, so the client is told to take the interface and nothing else.
* A pushed DNS server address is *not* filtered, because it is needed — but it
  can change between reconnections depending on which gateway the session lands
  on. An up-script captures the actually-pushed address and hands it to the
  daemon, which updates the resolver entry for that tunnel. A value hardcoded at
  configuration time is right about half the time, and the failure looks like "the
  tunnel is up but names do not resolve".
* One client certificate connects once — on some servers. Those without duplicate-CN
  allowed assign the same address to a second client and the two then evict each
  other in a loop. Measured on one such server: a second client produced repeated
  resets on both ends, zero when only one was connected. Another server assigned
  distinct addresses and tolerated both.
  Because the configuration alone cannot tell these apart, the warning is raised
  **only when reset counts actually rise** on a tunnel whose certificate is also
  used by another enabled tunnel. Warning on the configuration alone would fire on
  the servers where it is harmless, and warnings that are usually wrong teach
  people to ignore warnings.

**3. `external-socks`** — a separate client process the core cannot replace,
reached over loopback.

```jsonc
outbound: { "type": "socks", "tag": "x", "server": "127.0.0.1", "server_port": 10808 }
units:    [ "wf-socks@x" ]
```

Needed whenever a protocol or extension exists in another implementation but not
in the core — for example a post-quantum VLESS encryption mode available in one
core and not the other. Rather than wait, run the other client next to the core.
Port allocation is managed by the daemon so two such tunnels cannot collide.

**4. `raw`** — the escape hatch. A textarea taking an outbound JSON object,
validated only against the binary's schema. This is what makes the system never a
blocker: a protocol released today is usable today. Every project examined that
has this escape hatch uses it constantly; every project without one has a
"skipping unsupported format" branch instead.

## Transports: obfuscation as a separate, composable thing

> **Deleted, 2026-09-21.** A transport is not a separate thing a person composes any more: it is
> `config.entryPoints` of the `Cloak + OpenVPN` catalogue entry, chosen with the tunnel because it
> arrives with the tunnel. The composability argued for here is what put a loopback port in two files
> that an operator had to keep in agreement by hand.


An obfuscation layer is not a tunnel and not a protocol. It is a local listener
that a tunnel points at, and it belongs to its own small interface so it can be
reused by more than one tunnel type.

```ts
interface TransportProvider<Config = unknown> {
  id: string                    // "cloak", …
  title: string
  schema(ctx): Promise<JSONSchema>
  plan(cfg: Config, ctx: PlanContext): {
    files?: ManagedFile[]
    units?: DesiredUnit[]
    localEndpoint: { host: string; port: number }
  }
}
```

A tunnel lists zero or more transports. Each produces a local endpoint, and the
tunnel's remote list becomes those endpoints. One tunnel with four transports is a
normal configuration: four obfuscated entry points at different sites, and the
client rotates between them.

Two behaviours worth knowing before designing around this shape:

* **An obfuscation client can keep listening after its far end has died.** The
  local socket stays open, so the tunnel daemon sees nothing wrong and only its own
  keepalive detects the failure. Whatever keepalive the server pushes is therefore
  overridden with a shorter, local one. Measured on one such setup: recovery went
  from 120 seconds to 42 by ignoring the pushed value and setting a local one, and
  the nominal value had to be chosen by measurement — a nominal 30 produced a real
  61.
* **These protocols authenticate on a timestamp.** A device whose clock is wrong
  will fail to establish the session while every direct tunnel works normally. On
  a board without a battery-backed clock this is the default state after being
  switched off, which makes it a first-class concern rather than an edge case. See
  [12-hardware-invariants.md](12-hardware-invariants.md).

## Uplinks and access points, same pattern

```ts
interface UplinkProvider { id: "ethernet" | "wifi-sta" | …; schema; plan }
interface AccessPointProvider { id: "hostapd" | …; schema; plan }
```

`wifi-sta` additionally exposes `scan()` and `signal()` through the platform
layer. Modelling the uplink as a provider is what makes an LTE modem or USB
tethering an added file later rather than a refactor.

## Subscriptions: the one place imperative code is correct

> **Superseded in part, 2026-09-21.** The first sentence is still the whole point: this is parsing, and
> parsing is code. Everything below it about *what the parsers produce* is wrong now. They normalised
> into a sing-box outbound, which nothing in this product can store, and there were six of them for six
> schemes the product does not all run. See
> [*Six parsers for three protocols, and the output nothing could save*](#six-parsers-for-three-protocols-and-the-output-nothing-could-save-2026-09-21)
> at the end of this document. The shape of a parser — a test predicate beside a parse function — is the
> part that survived.

Subscription link formats — `vless://`, `vmess://`, `ss://`, `trojan://`,
`hysteria2://`, `tuic://` — are not specified anywhere. They differ between
clients, some are base64-wrapped JSON, and several have client-specific variants.
No schema can be derived; this is parsing, and parsing is code.

The best-organised implementation found is a registry of parsers, each with a test
predicate and a parse function, normalising into one internal representation, with
separate producers per output format. That shape is worth copying:

```ts
interface SubscriptionParser {
  id: string
  test(line: string): boolean
  parse(line: string): SingBoxOutbound
}
```

Registry, one parser per scheme, a fixture file per real-world variant, and a test
that every fixture round-trips.

**Refresh is automatic, on a timer.** A provider that moves an endpoint should not
require the operator to notice. Since schema 9 a subscription is a group whose
members are what the feed offers, and the device chooses among them; see "Groups"
below. (Until 2026-10-14 this said a withdrawn node referenced by the priority order
was kept and re-pointing was "a decision, not a side effect"; the bench board then
spent a day failing over to a node its provider had withdrawn.) The existing packages in this area are small and
young; the parsers are worth writing here with tests rather than taking on a
dependency whose failure mode is a silently mangled endpoint.

## Rule sets, and why an unfetchable one is refused rather than ignored

A rule set is a list of match terms — a geo database, a blocklist — referenced by tag from a routing
rule. `remote` sets are downloaded by the proxy core; `local` ones are read from a file on the device.

**The core resolves every rule set when it starts, and one it cannot obtain is fatal to the whole
process.** That is the fact that decides how this is validated. A `remote` set with no URL, or a
`local` set with no path, does not degrade into "that one rule matches nothing": it takes the tunnels,
the access point's routing and the management path's exemptions down with it, and the symptom is a unit
that will not start for reasons which never mention a rule set. So both are refused at plan time, where
the problem is one field with a pointer into the document, rather than at apply time where it is a
service that failed and a journal to read.

A `remote` set on a profile with **no enabled uplink** is a warning rather than a refusal. It is a
legitimate configuration on a device that has a working uplink, and refusing it would make the feature
unusable — but the failure it predicts is the confusing kind, so the warning says plainly that the core
will not start at all and that the message it gives will not mention the rule set. The hint names the
alternative that needs no network: a local set with a file on the device.

Mixed sources (`remote` with a `path`, `local` with a `url`) are warnings naming the field that is
ignored, so the profile says where something comes from without a reader having to know which field
wins.

## What adding a protocol costs

> **Superseded, 2026-09-21.** The table below prices a protocol at nothing. That price was real for
> this repository and was paid, in full, by the owner's configuration. Epic E moves it back here and
> states the new cost openly at the end of this document.


| Situation | Work required |
|---|---|
| The core gains a protocol | **Nothing.** It appears in the schema and renders. |
| …and you want nice labels for it | ~10 lines of metadata overlay, optional. |
| A protocol exists only in another client | One `external-socks` configuration; no code if the client takes a config file. |
| A new tunnel daemon that creates an interface | One provider, roughly the size of the OpenVPN one. |
| A new obfuscation layer | One transport provider. |
| A new subscription link format | One parser plus fixtures. |
| Something nobody has modelled yet | Paste the outbound JSON. Works immediately. |

Compare with the measured baseline elsewhere: one protocol, five files, and a
field list that now disagrees with itself in four places.

## Transports, and the orphan rule seen in reverse

> **Partly superseded, 2026-09-21.** The orphan lesson stands and is now enforced for every file a
> catalogue entry produces. The shape it is told through — a separate `transports` list with a
> command line in it — is gone.


The unit template `wf-transport@.service` shipped from the beginning and named `<transportDir>/%i.sh`.
**Nothing wrote that file and no instance was ever enabled** — a configured transport reserved a port and
did nothing else.

This is the mirror image of the orphan the artefact-consumer rule was written for: **a unit with no file,
rather than a file with no unit.** Both rules are needed, and the second one is easier to miss because the
artefact table is where people look.

The provider takes a command and a **required** `localPort`. Required, not chosen by the daemon, because a
transport's port appears in the tunnel's own configuration — often inside an opaque blob nothing here can
rewrite — so a port the daemon picked would not be the port the tunnel dials.

The script is `0700`, an optional configuration file `0600`, and both are emitted through their own channel
in `EmitResult` because **a transport is not a tunnel**: nothing selects it and it has no outbound object.

Proved on the board with a transport that really listens: `wf-transport@obfs` and `wf-socks@viaobfs` both
`active enabled`, `LISTEN 127.0.0.1:41000`.

## Groups: a subscription is a group of tunnels (schema 9, 2026-10-14)

**A subscription is a group**, stored in the profile at `/groups`: its URL (a secret of kind
`subscription-url`), its refresh interval, and its **members** — the nodes the feed offers now. A member
is a catalogue configuration (only VLESS comes from a feed today) with an id, a name and the feed's
identity for the node (`protocol://server:port`). Every field of a member is written by the refresh and
marked `subscription`; nothing in the interface edits one.

Traffic of a group sticks to one healthy member and moves to the healthy member with the best score
(latency, jitter, loss — `core/health.ts`) when that one fails. With no member healthy it stays on, or moves
to, a member that still answers; only with none answering does it go to `block` (see "The last resort"
below). There is no order: the members are whatever the feed offers. A group is used exactly like a tunnel:

* named by **`/policy/egress`** it carries everything no rule names — one id, a group or a tunnel, not a list;
* with **`resources`** it carries those destinations, through a guard like any resource tunnel;
* named by a **routing rule** or a **`via`** (an OpenVPN tunnel's or another group's) it carries that;
* with a **`via`** of its own, its members connect to their servers through what it names (2026-11-19,
  "A group that connects through another").

### Why the model changed

Before schema 9 each node was a separate tunnel with `derivedFrom`, the failover order was
`policy.priority` beside them, and the refresh had to keep the two in step. It did that by guessing: keep a
withdrawn node the list still named, move it to a "free" node, add the rest disabled. On the bench board on
2026-10-13 the `cryptocat` feed had withdrawn `82.22.50.101:8080`, the node `france` was built from, and
offered two others; the list went on naming the dead one, and the device failed over to it. The owner's
model is simpler and has nothing to keep in step: everything a subscription offers is one group.

### How it runs

* **Members are planned as tunnels.** `core/groups.ts` appends each enabled group's members to the tunnel
  list for one plan — after a person's tunnels, in group and member order — so the catalogue entry, the
  external carrier, its unit and its loopback port apply unchanged. Ports follow document order
  (`core/emit.ts`), so a feed adding a node never moves a person's tunnel.
* **A member that cannot be planned is a warning**, `group_member_unusable`, and is left out of its
  group's selector. A feed offering one node this build cannot run must not stop the others.
* **Each group is a selector tagged with the group's id** (`generate/core-config.ts`): its planned members,
  then `block`. The main selector `wf-selector` holds the egress and the fallback, and nothing else; every
  consumer of `wf-selector` (`via: failover`, the tunnel resolver, `route.final`, fall-through) is unchanged.
* **The watchdog chooses per group** (`core/watchdog.ts`): it probes each group's members — groups side by
  side, members one after another — decides with `decideSelection` and an empty order, and points the
  group's selector at the result. Then it decides the main selector: egress while any member of an egress
  group is healthy or, failing that, answers; the fallback after `failStreak` rounds with none answering.
* **Stickiness protects a member that has worked.** A core starts each group on its first member; a member
  this process has not yet seen healthy is not held for `failStreak` rounds. Measured reason: the board's
  `claude` feed lists a REALITY node first that never answers, which would otherwise cost a minute or more of
  Claude after every core restart.
* **The last resort: thresholds rank, only failing to carry traffic refuses it** (2026-11-19).
  *Symptom.* Clients on the access point got `PR_CONNECT_RESET_ERROR` for claude.ai; the core log had
  `open connection to 160.79.104.10:443 using outbound/block[block]: operation not permitted`.
  *Measured* on the bench board (Orange Pi Zero3), 2026-11-19, 15:13–16:32 MSK: group `claude` — `claude-1`,
  a VLESS+REALITY node that answers nothing, and `claude-2`, a working node — moved
  `claude-2 → block → claude-2` 23 times, every 2–10 minutes. The daemon logged
  `{"group":"claude","from":"claude-2","to":"block","msg":"nothing is healthy, and this profile blocks rather than leaking traffic outside the tunnel"}`,
  and the event ring had `health.degraded: claude-2 failed its health check: jitter 418ms over 250ms`.
  Over the same period `https://claude.ai/` answered through `claude-2`'s own local SOCKS port in
  0.7–3.7 s, every time.
  *What was found.* `decideSelection` only ever chose a member that passed all three thresholds, and with
  none passing it chose `onAllDown` — for a group, `block`. A latency or jitter limit means "prefer
  another member", which is sensible only while there is one within its limits; with none it meant
  "refuse the traffic". It is the trap found for guarded tunnels on 2026-09-21 (`judgeReachability`, the
  `partner` case in `16-implementation-notes.md`): a ranking threshold deciding an availability question.
  Groups and the main egress had been left with it.
  *Decision.* `TunnelHealth.answers` — at least one probe came back and loss is within `maxLossPercent`;
  latency and jitter are not part of it — separates "worse" from "dead". With nothing healthy,
  `decideSelection` keeps the current choice while it answers (with `sticky`), otherwise takes the first
  answering tunnel in the configured order, then the answering one with the lowest `lastResortScore`
  (the same weights as `score`). The fallback is reached only when nothing answers. Reasons say what was
  traded: for the measured reading, `nothing is within its limits; chose claude-2, which still answers (jitter 418ms over 250ms)`.
  The same applies to the main selector, deliberately: its only alternatives to the egress are `block` and
  `direct`, a slow exit beats refusing traffic and beats sending it outside the tunnel by more, and a main
  selector judged on quality would undo the group's last resort by moving everything to the fallback past
  it.
  *Flapping is guarded in both directions.* A held last resort is not traded for another degraded member
  that measures better, and survives one silent round: it is let go only after `failStreak` consecutive
  rounds without answering (`notAnsweringStreaks`), the same tolerance a healthy member gets. A member that
  turns healthy wins at once, as before. A member that answers nothing still leads to `block` after
  `failStreak` rounds. A first member never seen answering is not held at all after a core restart, for the
  reason in the bullet above. Tests: `test/health.test.ts` and `test/watchdog.test.ts`, "the last resort"
  and "2026-11-19" cases, including the measured pair (one silent member, one jittery → the jittery one,
  held across eight rounds, the egress never sent to the fallback).
  *Why the alternatives lost.* Raising `maxJitterMs` for the whole device would re-tune the category error
  rather than remove it: there is no jitter limit that is right both for ranking two working members and
  for deciding whether to refuse the only one, and a higher limit would stop the watchdog from preferring a
  steady member over an erratic one where both exist. Relying on `Group.preferred` — the workaround set on
  the device, `preferred = claude-2` — works for one group that a person is watching, but it is a person
  doing the watchdog's job: it does not cover the main egress, a group nobody has chosen in, or a feed
  refresh that drops the chosen member. With this change that workaround is unnecessary.
* **A person can choose the member** (`Group.preferred`, 2026-11-02). Asked for after the watchdog kept
  the za-stenoy.ru group on Germany for a day while the owner wanted Poland. The event log shows it was
  doing what it was built to do: at 01:28 on 2026-11-01 it scored Germany R1 at 208, Poland R1 at 412
  and Poland R2 at 383 (lower is better), and on 17:23 Germany R1 at 216 against Poland R1 at 359.
  Pointing the core's selector by hand did not hold either. The watchdog respects a hand-made selection
  only while that member stays healthy, and it was failing the 250 ms jitter limit about every 10–20
  minutes. A core restart forgets the selection altogether. A chosen member is held while it answers
  at all; latency and jitter do not move it. It is let go after `failStreak` rounds in which nothing
  answered, and taken back the first round it answers again. Plain stickiness has no way back: once
  moved, it stays. The choice is an edit to the profile and takes effect when applied. It changes no
  generated file, so the apply is `hot`. A refresh that removes the chosen member drops the choice
  and says so.
  *Corrected 2026-11-03: choosing moved only new connections.* The owner chose Germany R2 in the
  panel and "nothing happened". The event log had the group selector on it at 20:04:33, within a
  round of the apply, yet at 20:05:39 `GET /connections` showed 33 connections still carried by
  Poland R1 against 16 by Germany R2. With `policy.sticky` on, every selector is generated with
  `interrupt_exist_connections: false`, and the core then moves only new connections; long-lived ones
  (messengers, streams) stay on the old member indefinitely. The reasoning that missed it treated a
  selector change as the switch itself. It is the switch for new connections only. Now a move *to* the
  chosen member also closes the group's connections carried by any other member
  (`CoreApi.closeThrough`, event `health.connections-moved`), and they reopen through the chosen one.
  The watchdog's own moves still leave connections to the sticky policy. A choice is a command;
  sticky exists to protect connections from the watchdog's judgement, not from the owner's.
  *Corrected 2026-11-19:* the reason above that plain stickiness let a member go "on jitter alone" held only
  while another member was within its limits. With none, the watchdog now keeps a member that answers
  (the last resort, above), so `preferred` is no longer needed merely to stop a jittery-but-working member
  from being replaced by `block`; it remains the way to say *which* member.
* **One namespace.** Tunnel, group and member ids are all outbound tags; a collision is
  `duplicate_tunnel_id`. The migration renames a member that shares its group's id (`claude` had derived a
  tunnel named `claude`; found by a dry run against the board's profile).

### The refresh

`refreshGroup` (`core/subscriptions.ts`) is pure: the members become the feed's nodes. A node still offered
keeps its member id and place (matched by identity, so a renamed label is an update); a new node is appended
as `<group>-<n>`; a dropped one leaves. Nothing outside the group is read or written.

The observer `subscription-refresh` (`core/subscription-refresh.ts`) decides **when** and **whether it
lands**. Every ten minutes it asks which groups are due — `refreshHours` since the last success (default 1),
or one hour after a failure — and for each:

* **No trusted clock, no round.** Due is a wall-clock comparison and this board has no RTC battery.
* **A failed fetch or a feed with no runnable node changes no member.** Only `lastRefresh` records it, with
  a reason built from the status or error code — never the error text, which can carry the URL.
* **`lastRefresh.ok` means the device runs what the feed says.** Held or failed to apply is `ok: false`,
  retried after an hour.
* **Not on top of unapplied edits.** If the active profile differs from the last applied one in anything
  but `lastRefresh`, the refresh is held: applying it would apply the edit too.
* **Plan first, apply only `hot` and `service`.** A plan needing a confirmation window is not stored; the
  event `subscription.refresh-held` says what it would have changed. Adding or removing a member rewrites
  the core's configuration and restarts it (`service`): expected, and rare.
* **An apply that fails puts the previous document back.**
* **`lastRefresh` is not an edit.** `recordSubscriptionRefresh` leaves the profile revision alone, so safe
  mode's count of failures is not reset twice a day by a timer.

Events: `subscription.refreshed`, `subscription.fetch-failed`, `subscription.refresh-held`,
`subscription.refresh-failed`; the watchdog's `health.switched` carries `group` when a group moved.

## OpenVPN's up-script treats the peer as hostile

The generated unit named `/opt/wayfarer/bin/tunnel-up` and **nothing in the tree wrote it** — a unit
referring to a file we never shipped. It is now `deploy/bin/tunnel-up`, installed by the installer rather
than generated, because it runs **as root, under OpenVPN, on data the peer controls**.

Everything in it assumes the peer is an attacker:

* exactly one `eval`, for the indexed variable lookup, and it cannot interpolate a value;
* only `dhcp-option DNS <ipv4>` is recognised, matched against a pattern rather than parsed;
* anything else is written to a `.rejected` file and logged, rather than silently dropped;
* the output filename is derived from the tunnel id **the unit set**, never from anything the peer said.

Tests assert it installs no routes and that the peer's text never reaches a shell.

**A name mismatch, caught before it ran:** the unit sets `WAYFARER_TUNNEL`, the script read
`WAYFARER_TUNNEL_ID`. Every captured resolver would have landed nowhere, silently, because the script
exits quietly when the id is absent rather than guessing a filename. A test now compares the two rather
than asserting either.

### The transcript a real peer produced

A peer was run pushing the three things that matter: `route 192.168.77.0 255.255.255.0` — **the
management network** — plus `redirect-gateway def1` and `dhcp-option DNS 10.99.0.1`.

Before: routing table **unchanged**, captured DNS **empty** — the route was correctly refused and the
resolver was lost with it. `route-nopull` suppresses *everything* the peer pushes, including the
`dhcp-option` the up-script exists to read.

After removing `route-nopull`, with `route-noexec` plus the two `pull-filter ignore` lines still keeping
the peer off the routing table: `OPTIONS IMPORT: --ip-win32 and/or --dhcp-option options modified`, routing
table still unchanged, `testvpn.dns 10.99.0.1` captured, and `testvpn.rejected` holding
`dhcp-option WINS 10.99.0.9`.

**Only a real peer shows this**, because the contradiction is between two options that each look correct.

### The reset-loop heuristic, and what it took to exercise

`core/tunnel-health.ts`: **three restarts with the current attempt under two minutes old** is the
connect-drop-connect pattern. A tunnel up for an hour that restarted three times last week is not
resetting.

Exercised with a real peer that rejects us: `NRestarts` climbed to 5, the apply failed verification and
reverted, and `way doctor` printed *The tunnel "certtest" has reconnected 5 times and has not stayed up…* —
naming the certificate rather than the clock, correctly, because this board's clock **is** synchronised.
The ordering matters: on a board with a wrong clock the clock is named first, because correcting it needs a
time query and every timestamp-authenticated transport fails while it is wrong.

## Probing a destination tunnel: the obvious target is the wrong one

> **Superseded 2026-09-24 (plan row G30).** This section and the next one describe a guard that was told
> what to fetch through a tunnel and blocked the tunnel when the fetch failed. Both halves are gone: see
> *The guard asks the tunnel, and blocks nothing* below. They are kept because the reasoning in them —
> and where it went wrong — is the record of how the design got here.

A tunnel's health is decided by fetching something **through** it. For a tunnel whose job is egress that is
a connectivity-check URL on the public internet, and the device-wide probe list is exactly right.

For a tunnel that exists to reach internal resources it is exactly wrong, and wrong in two separate ways.

**It has no route to the internet at all.** Probing it with a public URL reports it dead on every round.
With `onUnavailable` defaulting to `block`, that refuses precisely the traffic the tunnel exists to carry —
a tunnel that works perfectly, reported broken by a measurement of a path it was never meant to have. So
`tunnel.probe.endpoints` takes something that exists *behind* that tunnel, and when nothing is given
**nothing can be measured about that tunnel at all**: health is `null`, the watchdog stays where it is,
and it records that it cannot move.

**This reverses what this section used to say, and the old reasoning is why.** It said the watchdog falls
back to **liveness** — the client is running and the core reports the outbound usable — and called that
weaker evidence about the right path. It is not evidence about the path at all. Measured on the bench
board, 2026-09-21: a tunnel held its unit active for an hour without once completing a key exchange, and
liveness reported it healthy for the whole hour. A verdict that cannot tell a working tunnel from one that
never negotiated is not a weak measurement, it is a confident answer to a different question — and a
watchdog acting on it moves for a reason that has nothing to do with whether traffic flows. `null` and
standing still is the honest outcome, and it is what the kill switch has to be built on.

**The obvious internal target is also wrong, and this is the part that costs an afternoon.** The natural
choice is the tunnel's own bare name — the domain the tunnel exists for. Measured against a real corporate
tunnel: the bare name resolved to dozens of addresses behind a round robin, **most of which serve nothing
on 80 or 443**, so a probe against it failed most rounds while the tunnel was entirely healthy. A specific
service behind the tunnel answered every time.

So the rule is: **probe a service, not a domain.** `wplan.internal.example` rather than `internal.example`.
A name that exists to be resolved is not a name that exists to be fetched, and the two are easy to confuse
because one is a prefix of the other.

The failure has the shape this project keeps finding: the measurement was real, it was repeatable, and it
was of the wrong thing — so it was believed. See
[16-implementation-notes](16-implementation-notes.md#the-questions-collected), question 7.

### When nothing is given, the peer's own address is measured — if the tunnel has one (2026-09-23)

`null` and standing still was honest, and on the bench board it hid nine hours. `corp` (Cloak + OpenVPN,
one entry point) could not reach its entry point from at least 22:15 on 2026-09-22 until 07:32:27 the next
morning — `connect: connection timed out` from the Cloak client all night, `TLS handshake failed` 93 times
inside it, `wf-openvpn@corp` never restarted — and the watchdog read it every round as *not measured (no
probe target)*, exactly as it read the working `relay`. A dead tunnel and a live one were one reading.

So a guard with no `probe.endpoints` now gets a target **when one is knowable from the tunnel itself**: the
resolver its OpenVPN peer pushed, which `tunnel-up` already captures to `/run/wayfarer/tunnel/<id>.dns`,
sent an ICMP echo **bound to the tunnel's own interface** (`ping -I`). For `corp` the peer pushes
`dhcp-option DNS 10.122.0.1`, which is also its `route-gateway` — the peer's end of the link.

* **Why an echo and not the core's URL probe.** The URL probe (`/proxies/<name>/delay`) is the only kind that
  existed, and it needs an HTTP server at the far end. A gateway or resolver promises none, and a fetch
  refused there reads as a dead tunnel — which with `onUnavailable: 'block'` refuses its traffic on a misfire.
* **Why bound to the interface.** Root-owned traffic takes the main table on this device (`wf-firewall`'s uid
  rules), so an unbound echo with the tunnel down leaves by the default route, and a host answering there
  would read as a live tunnel. `SO_BINDTODEVICE` skips the routing decision.
* **Three outcomes, not two.** No reply, *No such device* and *Network is unreachable* are a dead tunnel. An
  echo that could not be sent at all — no `ping` binary, no permission — is not counted, and a round made only
  of those is `not measured` with the reason, so a missing binary never blocks a tunnel.
* **Both halves must be the tunnel's own.** An interface of its own, from the last plan
  (`tunnelUnits[].interfaces`), and a pushed address, from the capture. A tunnel carried through a local
  client — VLESS through xray, a proxy — creates no interface and never gets a default, whatever files
  happen to exist for it. That is what keeps this away from `relay`, the tunnel the owner's session runs
  over: asserted in `test/guard-default-target.test.ts` with a capture file named for it and every probe
  failing, and its outcome held field for field to what the watchdog produced before.
* **An explicit `probe.endpoints` always wins**, and what a failed measurement *does* is unchanged: the
  profile's `onUnavailable`, after the same `failStreak`.
* **A tunnel whose peer has pushed nothing since boot** (`/run` starts empty) stays `not measured` and says
  that is why. The capture is written on connect and never removed, so a tunnel that connected once and
  then died is measured against its last peer's address — which is the measurement wanted.

The watchdog's observer now fails from the **first** unreachable round of a guard, not only once it is
blocked: blocking waits for the streak, and never comes when the selector cannot be moved.

## The guard asks the tunnel, and blocks nothing (2026-09-24)

**The symptom.** Measured on the bench board, 2026-09-24: `partner` (OpenVPN, `onUnavailable: block`)
carried `probe: { endpoints: ["http://172.30.0.212/"] }` — one of its **own resources**
(`172.30.0.212/32` is in its `resources.ipCidr`), put there because the field's documentation said *"give a
destination tunnel something that exists behind it"*. Overnight that server stopped answering on port 80
(it still answered HTTPS with `202`). The guard read the tunnel dead and moved `wf-guard-partner` to `block`,
refusing every destination behind it — while its pushed `route-gateway` `10.136.0.1` answered pings over
`wfvpnprt` in 95 ms with no loss. It was fixed by hand by removing the probe, after which the 2026-09-23
default applied: an echo to the pushed resolver — for `partner` `77.88.8.8` and `8.8.8.8`, public
resolvers that say nothing about the tunnel.

**A finding that changes the account of the night.** Measured against sing-box 1.14.1 on 2026-09-24
(`apps/daemon/test/fixtures/core-api/delay-http-url-ignored.txt`): the core's delay test replaces any
`http://` URL with its own default and dials `www.gstatic.com:443` — for `http://cp.cloudflare.com/…`, for
a blackhole address, and with no URL at all; only an `https://` URL is dialled as given
(`delay-https.txt`). If the board's 1.14.0 does the same — **an assumption until checked there** — the
guard never fetched `172.30.0.212` at all: it measured Google through `partner`, and what failed overnight was
that path. Either way the conclusion stands, because both the URL the owner wrote and the URL the core
actually used were things the tunnel carries rather than the tunnel. The same applies to the device-wide
`policy.probes.endpoints`, which are both `http://`: every failover probe on 1.14.1 measures
`www.gstatic.com`.

### What replaced it

**1. Liveness belongs to the catalogue entry** (`CatalogueEntry.liveness`, `core/liveness.ts`). The guard
is given a tunnel's id, its protocol and the interfaces its last plan recorded, and nothing it carries.

* **OpenVPN and Cloak + OpenVPN — the peer's own keepalive.** The generated configuration ends in
  `status /run/wayfarer/openvpn/<id>.status 5`; the client rewrites that file every five seconds, and its
  `TCP/UDP read bytes` counts every byte read from the link, the peer's keepalive pings included. Measured
  with OpenVPN 2.6.14 against a peer pushing `ping 15`, `ping-restart 120`: idle, the counter went
  0 → 4927 → 5039; with the server silenced it stayed at 5363 while write bytes kept rising; at the
  120 s ping-restart it reset to 0 and the interface disappeared (`test/fixtures/openvpn/`). The tun's
  own counters are not this: a keepalive is a transport packet and never reaches the tun. The status file
  won over the management interface because the socket takes one client at a time and must be held open
  for real-time counts. A counter unchanged for three of the keepalive intervals the peer pushed reads
  dead — the `ping N` in the client's own PUSH_REPLY journal line, because it is in no environment
  variable (`ping 15` → 45 s, `ping 10` → 30 s); 60 s when that line is not found, and the reading says so.
* **Sampled every five seconds, not once a round** (corrected 2026-09-24, round 2). The first build read
  the counter only in the watchdog round, so the silence clock started when a round *noticed* the counter
  had stopped. Measured on the board: `corp`'s transport stopped at 08:39:27, the counter froze at
  10662, and the first dead reading came at 08:41:22 — about 115 s against a claimed 90. The counter is
  now sampled at the rate OpenVPN rewrites it, and a sample that changes a tunnel's standing runs a round
  at once.
* **Confirmed by an echo to the gateway the peer pushed**, over the tunnel's own interface. It counts only
  if that gateway has answered **on this connection**: a gateway that never answers ICMP is *not
  measurable*, never dead. The connection is the capture's inode — `tunnel-up` renames a new
  `<id>.gateway` into place on every connect. The confirming signal now confirms: a gateway that answered
  on this connection and has stopped, **together with** a counter flat across two status writes (10 s),
  reads dead in the round that sees both. Neither alone is — an idle peer's counter is flat between
  keepalives, and one echo can be lost on a working path.
* **Detection time, measured on the board** (corrected 2026-09-24, G31). The sentence above said such a
  tunnel "is dead at once", and it was read as "a dead tunnel is detected in about 10 s": the 10 s is only
  the counter's flat window inside one reading, and a reading happens when a round runs. Measured on the
  bench board by stopping a tunnel's transport and timing the first dead reading: **~27–32 s when the
  gateway echo confirms**, **~45–52 s on the keepalive alone**. The owner accepted ~30 s. The arithmetic
  that bounds it: with a gateway that has answered on this connection, the first round that starts 10 s or
  more after the peer's packets stop — up to the 30 s interval plus 10 s, plus up to 8 s of echoes, so at
  most about 50 s. On the keepalive alone, 3 × N + 15 s (a 5 s status write and a 5 s sample on each
  side), then an immediate round: 45 s for `ping 10`, 60 s for `ping 15`, 75 s when the interval is
  unknown; add whatever the round measures before that tunnel (up to about 8 s per OpenVPN tunnel whose
  echoes are lost). A `fall-through` tunnel's traffic moves only after **two** consecutive dead rounds
  (G31, below), so about a round later still.
* **Learning the gateway took a route of our own.** Measured with 2.6.14: with the peer's routes filtered
  and no `route` line in the client configuration, OpenVPN builds no route list and `route_vpn_gateway` is
  **absent** from the up-script's environment, although the PUSH_REPLY carried `route-gateway 10.136.0.1`.
  The generated configuration therefore carries `route 192.0.2.1 255.255.255.255` (TEST-NET-1): with it
  `route_vpn_gateway` is `10.136.0.1` for a `topology subnet` peer and the point-to-point peer (`10.136.0.5`)
  for `net30`, and `ip route` shows the route installed in neither case, because `route-noexec` stands.
* **The status directory is not `/run/wayfarer/tunnel`.** The resolver watch wakes on every change there,
  and a file rewritten every five seconds per tunnel would wake it every five seconds. It is
  `/run/wayfarer/openvpn`, created by the unit template's `RuntimeDirectory=` (preserved on stop): OpenVPN
  opens the status file once at start and, if the directory is missing, writes none for the life of the
  process.
* **VLESS and the proxy entry — no session, so traffic first and neutral checks only when idle.** Each
  round samples the core's `GET /connections` and counts only the **growth** of downloaded bytes per
  outbound since the previous sample (a connection present in both contributes its difference, a new one
  all of its bytes, a gone one nothing; uploads never count). Any growth is *alive* and no check is sent.
  Idle, the core's delay test is sent through the outbound to three neutral HTTPS checks (Cloudflare,
  Google, Mozilla), decided by majority of all three. xray's own health mechanism, Observatory, is the same
  request to a `generate_204` responder, which is why it was not added.
* **WireGuard** (F2) adds a kind — handshake age — to `LivenessMethod`; nothing in the guard changes.

**2. `tunnels[].probe` is gone** (schema 8). Stored documents lose it by migration; a document at 8 that
names it is refused by name (`tunnel_field_removed`), because every object in this schema refuses a
property it does not describe and the generic wording — `Unexpected property` — would not say it was
removed on purpose.

**3. Under `block` the guard measures and reports; it moves nothing.** Verified in the code before
relying on it: an OpenVPN outbound is `{type: direct, bind_interface: wfvpn…}` (`planOpenVpnBody`), so it
leaves by that device or fails; the VLESS outbound is either the core's own VLESS client or a SOCKS hop to a
local xray whose configuration holds one VLESS outbound and nothing else (`xrayConfig`); the proxy entry is
a SOCKS/HTTP outbound. None has a path around its server, so a dead tunnel's traffic fails whether or not
the selector moves. The selector is still generated — removing it would restart the core — and a selector
found on `block`, which nothing in this build puts there, is put back on its tunnel once and recorded
(`guard.unparked`).

**`fall-through` was not what it said** until G31, the same day: no selector was generated for it and
its rule pointed at the tunnel's own outbound, so while the tunnel was down its traffic failed exactly as
under `block`. It is now real — see *`fall-through`: a route around a dead tunnel* below.

**4. The reading.** `GET /api/observers` → `tunnel-watchdog` → one item per tunnel with `state`,
`method` (peer keepalive, gateway echo, traffic through it, neutral endpoints, not measured), `note` (the
reading), `action` (what was done — for a dead tunnel on `block`: *its traffic is NOT being blocked by the
guard* and why) and `tone` (`bad` is red). Status shows each; the Tunnels list shows `state, by method`.

## `fall-through`: a route around a dead tunnel (G31, 2026-09-24)

**The finding.** While building G30: a tunnel on `onUnavailable: fall-through` had no selector and its rule
pointed at the tunnel's own outbound, so the interface's *"Let it through: Traffic goes out the ordinary way
instead"* was false. The owner chose to build it rather than remove the option, with one condition: since a
false reading here **leaks** traffic outside the tunnel, only the G30 liveness answer may move it.

**The configuration** (`generate/core-config.ts`, `routing-rules.ts`). Per enabled `resource` tunnel on
`fall-through`:

* `wf-fall-<id>` — a selector of **the tunnel, then `wf-selector`**, default the tunnel,
  `interrupt_exist_connections: true`. The tunnel's routing rule points at it. `block` tunnels are
  untouched: `wf-guard-<id>` is still the tunnel and `block` and nothing else, so no member that could leak
  is added to them.
* **Why `wf-selector` is "the ordinary way".** The exact meaning — *what this traffic would do if the
  tunnel's rule did not exist* — cannot be expressed: a routing rule is final, the core has no "skip this
  rule" a selector could choose, and the rules below can split the tunnel's resources several ways.
  `route.final` is defined for every profile and is where the rule list ends. On the bench board it is
  `direct` (no alternative tunnel, `onAllDown: direct`). **Rules below the tunnel's are not consulted while
  it falls through**, and on the board that matters: `hq`'s `10.0.0.0/8` covers `corp`'s
  `10.148.0.0/16` and `10.122.0.0/24`, so a fallen-through `corp` sends those destinations `direct`, not
  into `hq`. The preview beside the rule says so.
* **Names.** A tunnel with a resolver of its own (`tunnels[].dns` — `corp`: `10.122.0.1` for
  `corp.internal`; `hq`: `10.184.100.5` for `hq.lan`) has its DNS server's `detour` changed
  from the tunnel to `wf-fall-dns-<id>`: the tunnel, then `wf-fall-dns-out`. The server's **address** is
  fixed in the configuration — only the path to it can be switched — and those resolvers exist only
  behind their tunnels, so sending the query to the same address the ordinary way would put it on the
  uplink towards an address that is not there (or is somebody else's). So the ordinary member is a SOCKS
  outbound to a SOCKS inbound on `127.0.0.1:10853`; the **first** routing rule answers anything arriving
  there as DNS (`hijack-dns`), and the **first** DNS rule answers anything from that inbound with
  `dns-tunnel`, the resolver unmatched names use (`dns.final`). The loop never proxies anything: whatever
  reaches the inbound is answered as DNS or not at all, and it listens on loopback only. A fall-through
  tunnel without a resolver of its own (`partner`-shaped) needs nothing: its names already resolve through
  `dns.final`. Nothing of this is generated for a profile without a fall-through tunnel, so the board's
  configuration is unchanged by this build until a tunnel is switched. That sing-box 1.14.0 carries the
  query over a SOCKS5 UDP associate to its own loopback inbound and hijacks it was an assumption until the
  acceptance run below measured it.
* **Why not the alternatives.** *A DNS server whose detour is `wf-fall-<id>`*: permitted by the core (the
  board's `dns-tunnel` already detours through `wf-selector`) and enough for a public resolver, but it
  sends the query for `10.122.0.1` out of the uplink. *A local rule-set file the guard rewrites*: the core
  watches local rule-sets and reloads them, but `sing-box check` — which the reconciler runs before writing
  anything — fails on a rule-set file that does not exist yet, and the file would be state outside the
  plan. *DNS rules on `clash_mode`*: one global mode for every tunnel. *1.14's `evaluate`/response
  matching, or an address-limited rule*: read in the core's DNS router source (1.14.0, `dns/router.go`), an
  exchange that **fails** returns its error and does not fall to the next rule — only a *rejected* response
  does — and any such fallback would fire on a resolver's hiccup rather than on the guard's verdict.

**The guard** (`watchdog.ts`, `runFallThrough`). Out after `FALL_THROUGH_DEAD_ROUNDS` = **2** strictly
consecutive dead rounds; back after `FALL_THROUGH_ALIVE_ROUNDS` = **3** strictly consecutive alive rounds.
A not-measurable round moves nothing and resets both counts, so it is never one of the dead rounds. The
resolver selector is set to match the traffic selector's settled position every round. Events:
`guard.fell-through`, `guard.fall-through-ended`, `guard.switch-failed`.

**Measured on the board** (G31 acceptance, 2026-09-24, build `37f4ec3`, tunnel `corp` switched to
`fall-through` for the run and restored to `block` after). `wf-transport@corp-corpsg` stopped at T0:
both selectors moved to the ordinary side at **~45 s** (gateway echo and keepalive), the item read
`FALLING THROUGH` with `fallingThroughSeconds`, and `guard.fell-through` was recorded — earlier than the 60–90 s the
arithmetic gave. [assumption: the keepalive sampler's nudge, which runs a round as soon as a standing
changes, brought the second dead round forward; not separated on the board] While fallen through, `corp.internal` queries to
`10.44.0.1` were answered NXDOMAIN in 12–17 ms (324 ms through the tunnel), so the resolver loop works on
the real core, and `/connections` showed `10.148.0.1:443` carried `wf-fall-corp → wf-selector →
direct`. The transport restarted: the tunnel was up at ~20 s and both selectors were back on `corp` at
**~82 s**, so **~60 s after the tunnel returned** — three alive rounds. The other guards did not move.
Restoring `block` removed `wf-fall-*` and the `10853` inbound, and drift read clean.

**Restarts.** The core keeps a selector's choice in its cache file; the daemon remembers nothing. So the
position is read back each round and judged against what this process saw. Found on the ordinary route
**without** a dead reading from this process (an earlier run, or a hand): a dead reading confirms it (it
is then an ordinary fall-through, back after three alive rounds); an **alive** reading puts it back on the
tunnel at once; a reading that could not be taken **moves nothing** and it stays out. A core restart that
forgot the choice is re-derived the same way: still dead, it falls through again at once.
`guard.unparked` for a `block` selector found on `block` is unchanged.

*Corrected after the acceptance run.* The first build put a found position back on the tunnel on *alive
or not measurable*, reasoning that the tunnel is the direction that cannot leak. Measured on the board:
`systemctl restart wayfarer` with `corp` fallen through and still dead — the core did not restart —
put both selectors back on `corp` within 5 s, where they stayed ~60 s (12 samples) before moving out
again. A fresh process has no earlier keepalive sample, so its first rounds read not measurable, and the
rule turned every daemon restart or deploy into a minute of a dead tunnel swallowing its traffic. "Cannot
leak" was true and beside the point: the owner chose `fall-through` so this traffic would not be lost,
and not measurable is not evidence either way — so it moves nothing in either direction, here as
everywhere else. `test/fall-through.test.ts` replays the sequence: restart → not measurable ×3 → dead.

**The fence.** Traffic to a tunnel's own followed networks (in `route_exclude_address`, recorded in
`/etc/wayfarer/fence.json` by `core/device-follower.ts`) never enters the core: the kernel routes it by the
tunnel's interface route. Falling through changes nothing for it, and nothing fights: while the dead
tunnel's interface still exists (OpenVPN keeps it until `ping-restart`) that traffic fails into it; once
the interface is gone its route goes with it and the kernel's default route carries it out of the uplink,
outside the core — which is what the fence already did before G31, for `block` tunnels too. The follower
adds or removes a network only when a tunnel interface gains or loses it; the fall-through selectors are
not among its inputs, so a fall-through neither adds nor removes a fence entry. The fall-through moves
only what the core routes — the tunnel's `resources` and its names.

**The reading.** Each watchdog item of a tunnel whose traffic is leaving outside it reads `FALLING
THROUGH`, `tone: bad`, and carries `fallingThroughSeconds` — monotonic seconds from when this daemon first
saw it to that reading. The panel shows *"Falling through — traffic is leaving outside the VPN since
HH:MM"*, working the time out on the viewer's clock from that and the reading's `ageSeconds`; the board has
no RTC. The field is declared in `ObserversResponse` (a field the schema does not declare is dropped) and
copied by name in `core/observers.ts` (which drops what it does not name).

## A path broken behind a live peer is restarted by nobody (2026-10-09)

**The symptom.** On the bench board, 2026-10-09 09:38–09:42, the core logged
`dial tcp 10.127.0.32:443: i/o timeout` through `office` (OpenVPN, four `remote` lines, `remote-random`)
five times. Measured at 09:44 with the same session up since 08:16: an HTTPS request to `10.127.0.32`
bound to `wfvpnoff` (bypassing the core) failed after 8 s, while the pushed gateway `10.32.128.1` and the
pushed resolver `192.168.244.5` answered pings over `wfvpnoff` in 40–47 ms and the resolver accepted TCP
on 53. The watchdog read the tunnel `alive` by peer keepalive throughout.

**Why nothing restarted it.** Each mechanism that could was answering a different question, and each
answered it correctly:

* OpenVPN's `ping-restart 120` fires on silence from the peer. The peer was not silent.
* systemd's `Restart=always` fires when the process exits. It did not.
* The watchdog measures the tunnel's own liveness (*The guard asks the tunnel, and blocks nothing*,
  above) and never restarts a unit in any case. Measuring a resource behind the tunnel was removed on
  2026-09-24 because one closed port on one server read as a dead tunnel; this is the same situation
  seen from the other side — one dead path behind a live tunnel reads as nothing.

**What fixed it.** `systemctl restart wf-openvpn@office` at 09:43: the client reconnected to another of
its servers (`213.226.70.3`; pushed subnet `10.32.192.0/20`, resolver `192.168.242.5`, where it had been
`172.255.195.138`, `10.32.128.0/20`, `192.168.244.5`). The first request straight after the restart
still failed; a minute later three requests bound to `wfvpnoff` and three through the core all
answered `200` in 0.15–0.17 s. Whether the old server's path to `10.127.0.32` was broken, or that host
is reachable only from some of the servers, was not established.

**The decision.** A manual reconnect, on the API and as a button on each running tunnel
(`POST /api/tunnels/:id/restart`, [07-api](07-api.md)). An automatic reconnect on a failing resource was
not built: it needs exactly the per-resource probe that was removed for its false readings, and a
reconnect on a misfire drops every connection through the tunnel. That remains an open question for the
owner rather than a default.

## Public resolvers are reached over TCP (2026-10-07)

**Symptom.** Through the device, a speed test was fast and pages were slow, most of all a site not opened
for a while. On the uplink's own wireless network the same laptop opened everything at once.

**What was found.** Chrome's Navigation Timing on the bench board: `www.messenger.com` spent 11 178 ms in
DNS and 64 ms connecting; `www.meta.com` 10 023 ms in DNS; 15 of 20 fresh `*.wordpress.com` names took
10.1 s each. Established connections ran at 116–150 Mbit/s. A raw capture on the access-point interface
showed the mechanism: the client sends an A and an HTTPS query for a new name 1 ms apart, the HTTPS one is
answered in 50 ms, the A one is not, the client retransmits it five times, and the answer arrives 10.0 s
after the first query.

The loss is outside the device. A capture on `end0` shows both queries leave and one answer comes back. Two
queries sent from one socket within 0–5 ms, straight out of `end0` (`SO_BINDTODEVICE`, no core involved):

| upstream | lost |
|---|---|
| `1.1.1.1`, `8.8.8.8`, `9.9.9.9`, back to back | about half of the pairs, every run |
| `1.1.1.1`, 100 ms apart | 0 |
| the ISP's resolver `198.51.100.30`, back to back | 0 |
| `1.1.1.1`, the two queries from two sockets | 0 |

Port 53 is not intercepted on the way (a query to an address with no resolver gets no answer; `1.1.1.1`
reports a site of its own, Google reports itself). The pattern — the second packet of a new UDP flow is lost
when it follows the first within a few milliseconds — is consistent with a connection-tracking race in the
NAT upstream of this device. That is an assumption: the router at `192.168.0.1` was not inspected.

The device turns that loss into the outage. The core sends **every** query to its UDP resolver from one
socket, so the browser's A and HTTPS queries become exactly that pair; then it waits 10 s for the lost one.
Without the device the laptop sends them from separate sockets to the uplink's resolver and never meets it.

**Measured, sing-box 1.14.0 on the board, resolver `1.1.1.1`, per exit** (ms; "pairs stuck" is an A + HTTPS
pair for a new name with one answer missing):

| exit (RTT) | one at a time, p50 | pairs stuck | 40 names at once |
|---|---|---|---|
| direct, `end0` (10 ms) | UDP 48 / TCP 47 | UDP **15/15** / TCP 0/15 | UDP **38 of 40 lost**, 12 s / TCP 0 lost, 75 ms |
| OpenVPN `partner` (~100 ms) | UDP 181 / TCP 203 | UDP 1/15 / TCP 0/15 | UDP 160 ms / TCP 263 ms |
| OpenVPN `corp` (~180 ms) | UDP 189 / TCP 190 | 0/15 / 0/15 | UDP 223 ms / TCP 395 ms |
| SOCKS `relay` (xray) | UDP **no answer, 25 of 25** / TCP 51 | UDP 15/15 / TCP 0/15 | UDP all lost / TCP 135 ms |

**The decision.** `dns-tunnel` (what unmatched names use) and `dns-direct` when the profile gives it a literal
address are `type: tcp`. A tunnel's own resolver stays UDP: nothing was measured to be lost inside a tunnel,
and a corporate resolver is not promised to answer TCP.

**What else was measured before deciding, because it was the risk:**

* *Connection cost.* 20 queries in a row opened one TCP connection; 40 at once opened none (they went down
  the open one). An idle connection is closed after a while, and the next query pays one round trip: +20 ms
  direct.
* *An unreachable or refusing resolver.* The core answers nothing at all, over UDP or TCP alike. TCP is no
  worse.
* *A flow that dies for good*, as when the exit changes under it: a relay that blackholes every flow that
  existed before a moment. TCP and UDP both lose two queries and open a new flow about 12 s later.
* *The path of a server with no `detour`.* Dialled straight out of the uplink: SYNs on `end0`, none on the
  tunnel that was both the first outbound and `route.final` in that test.

**Why the alternatives lost.** *Keep UDP and point it at the ISP's resolver*: no loss on this uplink, but
the address belongs to one network, and the device moves. *DNS over TLS*: the same TCP, plus encryption —
but certificate validation needs a name the profile does not have; `1.1.1.1` has an IP certificate, an
arbitrary address from the profile does not. It is the next step, as a profile option, not a silent change.
*A shorter timeout*: the core does not expose one for this, and it would make the loss cheaper, not gone.

**Verified on the board after the apply** (transaction `4b645cb4313fd280`, class `service`, 2026-10-07; `way
drift` then reported the device matching its profile). From a laptop on the access point, through
`10.44.0.1`: A + HTTPS pairs for new names 0 of 15 stuck (worst of a pair p50 59 ms, max 71 ms), 25 in a row
p50 54 ms, 40 at once 97 ms with none lost; `corp.internal` and `hq.lan` still answered through
their tunnels' resolvers. In Chrome, 20 fresh `*.wordpress.com` names took 131–312 ms each (before: 15 of 20
at 10.1 s), and `www.meta.com` spent 57 ms in DNS (before: 10 023 ms).

**The risk that is left, not measured.** A network that blocks TCP/53 and allows UDP/53 would leave
`dns-tunnel` with no answers while the selector is `direct` (inside a tunnel the uplink's filter does not
apply). Not seen on any network so far; the device could not be put on one to measure it.

**Two traps met on the way.**

* `detour` to an empty `direct` outbound: sing-box 1.14.0 exits at start with *"detour to an empty direct
  outbound makes no sense"*, and `sing-box check` passes the same file. The literal `dns-direct` had exactly
  that detour, so that configuration could never have started; the board runs `auto` and never met it.
  `dns-tunnel` detours through `wf-selector`, which contains the empty `direct`, and starts and answers.
* A test meant to bypass the core by setting the core's mark (`SO_MARK` 487) on a socket bypassed nothing:
  there is no `fwmark` rule in `ip rule`; the core leaves the tun by binding its sockets to the uplink, not
  by its mark. Every "direct" figure from that test was the core's own answer (2 ms to `1.1.1.1`, against a
  10 ms ping). The figures above are from sockets bound to `end0`.

## An internal name will not open on a phone: the client is usually why

**Symptom:** a browser says it *could not find the server's IP address* for a name that exists only
behind a tunnel — an internal corporate host, say — while everything else on that device works, and the
same name opens from a laptop on the same network.

**It is almost certainly not this device.** Modern phones resolve names through a privacy service rather
than through the network they are joined to. While that is on, a query for an internal name never reaches
this device at all: it goes to a resolver on the public internet, which has never heard of that name and
correctly says so. No configuration here can change that, because the question never arrives.

Measured on the bench board, 2026-09-21, with query logging on, over one four-minute window with both
devices joined and active:

| client | DNS queries reaching this device |
| --- | --- |
| laptop | 105 |
| phone | 13 |

The phone was associated, exchanging traffic, and asking this device for almost nothing. The laptop asked
for everything, which is exactly why the same name had always worked there.

**What fixed it**, on the user's phone, in this order:

1. turn off the network's IP-address-tracking limit for this Wi-Fi network — the per-network privacy
   relay setting;
2. turn Wi-Fi off and on again.

**Both were done at once, so which one mattered is not known**, and it is recorded that way deliberately
rather than attributed after the fact to whichever sounds better. The second step is not optional even if
the first was the cause: while a name is failing, a client caches the failure, and it will keep answering
itself from that memory for some minutes after the fault is fixed. **After any repair to name resolution
on this device, the client needs its cache cleared or it will continue to report the old failure.**

Worth stating plainly because the appearance is misleading: *a network where one device resolves internal
names and another does not* looks exactly like a broken router, and the first instinct is to reconfigure
the router. The way to tell the difference in one reading is to turn on **Record the names clients look
up** in the DNS section of the profile, watch for a query from that client's address, and turn it off
again. No query arriving is the answer.

Also check, on the client: that its DNS is set to Automatic rather than a manual address, and that no
device-management profile is supplying a resolver of its own.

### And before any of that: the obvious name is often the wrong name

A client failing on the **bare** internal domain frequently means the network is working.

Measured on the bench board, 2026-09-21, asking a corporate resolver directly through its own tunnel for
the bare name it serves: it answered, and returned **zero addresses**. The services live beneath that name,
not at it. The same is true of the other internal domain here — it does not answer on 80 or 443 either,
because the name resolves to a rotation of addresses most of which serve nothing.

So `corp.internal` failing while `something.corp.internal` works is not a fault, and a
client reporting "could not find the server's IP address" for the bare name is reporting the truth.

This is the same trap as choosing a health probe target, one layer out: **the obvious name to try is the
one the tunnel is named after, and that is usually the one name nobody serves.** Try a specific service
before concluding anything.


## What the owner actually met (2026-09-21)

The design above removes per-protocol code from this repository. It does not remove the
work — it **relocates it into the owner's configuration**, and that is a worse place for
it than the one it came from.

Configuring the four tunnels running on the bench required typing, into profile fields:
the command line that starts each client, the contents of each client's configuration
file, and the loopback port each one listens on. Three consequences followed, all
observed rather than predicted:

* **A flag error is silent.** The fourth tunnel would not start because this project
  writes a client's configuration as `<id>.conf` and that client infers its format from
  the file extension. The fix was one word in a command line. Neither side is wrong; the
  operator paid for the collision, three times over, each failure invisible until the
  previous one was fixed and all three presenting identically as *a client that will not
  start*.
* **The fields a person must fill are not all shown.** A tunnel's obfuscation transport,
  the destinations it exists to reach, and its health probe have no control in the
  interface at all. Every tunnel on the bench was therefore configurable through the API
  alone — and nothing in the product said so.
* **A command line in a profile is code**, and it is code that is not compiled, not
  typechecked, not tested, not reviewed and not versioned. The economy was accounting,
  not engineering.

**The replacement**, decided by the owner: a curated catalogue — **OpenVPN, Cloak +
OpenVPN and Xray**, narrowed from six on the day it was written, with VLESS, Shadowsocks
and WireGuard moved to a following epic because none of them runs on a board this project
manages and each would otherwise be written against a reconstructed shape — where each
entry knows its own binary,
arguments, configuration file name *and format*, unit shape and port allocation, and
each has a screen designed for it. Nothing outside the catalogue exists, in the
interface or in the API: the `raw` provider and the schema-driven renderer are deleted
rather than hidden, because a hidden inconsistency is still the inconsistency.

The cost is accepted with open eyes: **a protocol the core gains no longer appears by
itself.** It becomes work here, and a profile naming anything outside the catalogue
cannot be imported. That is the price of a device whose owner can configure it from a
phone without a manual, and the owner chose to pay it.

## What the deletion actually removed, and one thing it moved (2026-09-21)

The catalogue and the schema were two halves of one change; this is the second half, where the general
path came out. Recorded here because "deleted rather than hidden" is a claim, and a claim about
deletion should name what went.

**Gone from the daemon:** `core/providers.ts`'s five-branch emitter, the `raw` provider and its
escape-hatch schema, the two loose `command` + `configFile` + `localPort` schemas, the curated list of
endpoint types a tunnel was allowed to be, the registry's ability to report a provider nobody designed
a screen for, `transportFiles`/`transportUnits` as a second channel out of emission, and
`GET /api/schemas/tunnel/:provider` — the route that fed the generic renderer.

**Kept, reduced:** `buildRegistry` answers one question, which is genuinely discovered and cannot be a
table: *which catalogue entries can this device run, and what is missing?* It walks the catalogue and
asks each entry. `validateTunnelConfigs` still runs a schema pass before anything is embedded, because
a fault found there carries a JSON Pointer into the profile while the same fault found later arrives as
a unit that will not start — but the schema is now ours, so the check needs no binary and no fetch.

### One boundary moved, deliberately: availability is not emission's business

The old emitter **skipped** a tunnel whose provider was unavailable. The consequence was measured in
the plan review rather than in a log: an operator missing a binary was shown a finding naming it and,
beside that finding, an apparently empty change. Nothing in the diff said what would have been written.

The two questions are now separate and asked in different places:

* *Can this device run this protocol?* An invariant check, which walks the catalogue, asks each entry's
  `availability()` and turns each stated requirement into `binary_missing` naming the binary, what it
  is needed for, and the tunnel that needs it. This is also how the obfuscation client came to be
  checked at all — the old check was a single branch on `provider === 'openvpn'`, and no other
  protocol's requirement existed, because adding one meant adding another branch on another name.
* *Can this configuration be planned?* Emission's question, and the only one it asks. It refuses when a
  catalogue entry cannot decide — a VLESS configuration whose carrier cannot be established — and
  otherwise produces the full diff whether or not the binaries are present.

Planning continues through a missing binary because nothing is applied while an error stands, and the
review is more useful showing both the finding and what the apply would have done.

### The carrier is stated in the plan, not in a log

A VLESS entry establishes its own carrier, and the sentence explaining the choice becomes a **note in
the plan the owner reads before applying**. He holds a link, not a preference, so the choice is made
for him; a choice made for somebody without a sentence explaining it is the confident answer nobody can
account for afterwards. The obvious alternative — writing it at apply time — puts it where only an
incident brings anybody looking.

If notes turn out to be the wrong surface for it, that is a change of surface. It is not a reason to
stop stating it.

### A collision that can no longer be stated, and the arm of the check that is left

`localPort` left the profile, so *two tunnels naming the same port* is no longer expressible: a port is
allocated, once, by the code that needs it. That arm of the port-collision check is now unreachable by
construction, and this is stated rather than left for somebody to discover while trying to test it.

The check is still reachable, through the field that remains: the core's control API bind address is an
owner-filled value, and nothing stops it naming a port inside the range this daemon allocates from. The
two then claim the same number and the check is the only thing that notices. That arm is exercised by a
test; the allocator is deliberately **not** taught to avoid the control API's port, because an error
naming the conflict is better than a generator quietly moving a number the owner chose.

## Six parsers for three protocols, and the output nothing could save (2026-09-21)

The catalogue made a tunnel a `{ protocol, config }` pair over three entries — OpenVPN,
Cloak + OpenVPN, VLESS — and schema 7 has a branch for each and no branch for anything else. The
subscription parsers had not been told. Each returned a **proxy-core outbound**: the core's own key
names and nesting, `{ type, server, server_port, uuid, tls: {…}, transport: {…} }`, and
`POST /api/subscriptions/parse` wrapped it as `{ provider: 'singbox-outbound', … }`.

**Every draft that route returned was unstorable.** Not awkward to store — unstorable: there is no
branch of schema 7 that accepts one, so the only possible fate of a parsed node was refusal at the
profile write, two layers away from the line number and the excerpt that would have made it
diagnosable. This is *outside the catalogue there is nothing* broken from the other end. The catalogue
was enforced at the write and ignored at the producer, and a producer nothing can consume is not a
producer.

### What replaced it

`ParsedNode` is now `{ scheme, label, protocol, config }`, and `config` is a configuration for
`TUNNEL_CONFIGS[protocol]` — the pair a stored tunnel is made of, minus the id, name and role a tunnel
also carries. `parseSubscription` validates every draft against that entry's own schema **before a
caller sees it**, so a parser that drifts from its catalogue entry, and a link whose values exceed the
bounds the entry sets, both fail at the line that caused them.

The check lives in the producer rather than in a test on purpose. A test proves the parsers written
today agree with the catalogue; the check proves it for the link somebody pastes next year.

### One parser, and five refusals that are not gaps

Only `vless://` maps. OpenVPN and Cloak + OpenVPN arrive as a file plus entry points and never as a
link, so there is nothing for a parser to do. That leaves five schemes — VMess, Shadowsocks, Trojan,
Hysteria 2, TUIC — whose parsers were deleted.

**Their test predicates were kept**, as `RECOGNISED_NOT_RUN`. Deleting them outright would have been
simpler and would have produced the wrong sentence: a `vmess://` line would fall through to *nothing
here parses a vmess link*, which reads as a hole in our coverage. It is not a hole. It is a decision
about what this product runs, and the refusal says so by name.

### Every refusal names both halves

**A refusal naming both what was rejected and what is accepted is an answer. A refusal naming only the
first is a riddle** — the person whose link did not take has to go and read documentation to learn what
would have. Three refusals obey it, and the sentence they end with is *derived from the catalogue*
rather than written out, so adding an entry cannot leave it stale:

- an unrun scheme names the scheme and the three protocols;
- an unnamed transport names the transport and the five that are accepted;
- an unnamed transport security names it and the accepted set.

The two lists of accepted values are read off the schemas, not restated. Two lists of the same set
drift, and the one that drifts is whichever was not updated.

### `allowInsecure` is refused, and that is a decision rather than an omission

A link that sets `allowInsecure` or `insecure` is refused, naming the parameter. The reasoning is in
[14-open-questions](14-open-questions.md); the short form is that dropping it silently yields a tunnel
which looks complete and fails certificate verification, and adding a field for it turns off the only
check that distinguishes a tunnel from a pipe to whoever answered.

### `/api/providers` survived the word, not the concept — and is now `/api/protocols` (2026-09-21)

The route outlived the registry it was named after. What it lists is every **catalogue entry** and
whether this device can run it, walked from `CATALOGUE_LIST`; it cannot be extended from outside, and
the extensible registry that shared the name is gone.

It kept the word *providers* for one release, which was one too many. A name that lies about its
purpose outlives every comment explaining it: the comment is read by whoever is already in the file,
the name by everyone else. It is now `GET /api/protocols`, and the response key is `protocols` rather
than `providers` for the same reason — renaming the route and leaving the body would have split one
fact across two vocabularies, which is the thing being fixed.

No deprecation window, because its only client consumer was deleted along with the generic form it
fed (recorded in `apps/ui/src/lib/api.ts`). **A route nothing calls is the one moment its name can be
corrected for free**, and that moment does not come back.

The file `core/providers.ts` deliberately keeps its old name: three modules outside E4's territory
import `buildRegistry` from that path, and its header says so.

## `Proxy`: one catalogue entry for three things a proxy can speak (2026-09-22)

The fourth catalogue entry, and the smallest by a distance. What the owner holds is *a proxy*; which
of HTTP, HTTPS and SOCKS it speaks is something his provider told him, not a product he has to choose
between. Three entries would have been three screens differing by one dropdown and three places to
fix the next thing found wrong with any of them.

**It emits an outbound object and nothing else.** No binary, no external process, no generated file,
no allocated port and no systemd unit. The installed core speaks `http` and `socks` natively — both
are in the outbound union of the schema this repository keeps a measured copy of,
`packages/protocols/test/fixtures/core-schema-sing-box-1.14.0.json`, entries 4 and 12 — and
`TunnelEmission` already makes `units`, `files` and `interfaces` optional, so this is a shape the
planner allowed rather than one it had to be given. Availability is unconditional, because nothing
can be missing and a verdict nobody can act on is worse than none.

**`https` is a type on the entry and not a checkbox beside one.** The core has no `https` outbound:
an HTTPS proxy is its `http` outbound with TLS enabled. Modelling that as a boolean would put two
fields in the document that can disagree — `type: "socks"` with `tls: true` means nothing — so the
choice is one closed set of three and the translation happens in the entry. The SOCKS version is
written out as `5` rather than left to a default: SOCKS4 has no user-name/password authentication, so
a version nobody stated is a credential that may silently mean nothing.

### The TLS fields are refused where they cannot apply, and `allowInsecure` is still absent

`tlsServerName` and `tlsCertificate` describe a handshake. On a `socks` or plain `http` proxy there is
no handshake to describe, so a configuration carrying either is **refused by name**, with a JSON
Pointer at the field. Emitting the outbound and dropping the fields was the other option and it is the
shape this repository already ruled against once: it produces a tunnel that looks complete and fails
for a reason its author wrote down and we discarded.

There is no `allowInsecure` and no control that turns certificate checking off, which is the same
decision recorded above rather than a new one — the switch removes the only check distinguishing a
tunnel from a pipe to whoever answered. What that refusal leaves open is a real need: a proxy whose
certificate this device has no reason to trust. `tlsCertificate` answers it **with verification still
on**, by supplying what to verify against. A test asserts the emitted object contains no `insecure`
anywhere, on the entry that would be the obvious place for it to come back.

## The age of a rule set, and what it can honestly be read from (2026-09-22)

A remote rule set is fetched by the core and cached in `experimental.cache_file`, and a failed refresh
**falls back to the copy on disk rather than refusing**. That was chosen deliberately and it is right:
a device that stops routing because a list could not be refetched turns a network blip into an outage.

The bill is that a stale list does not know addresses allocated since it was written, so a rule meant
to send a whole country somewhere quietly stops covering part of it — with the tunnel up, the rule
present and the core healthy. Nothing looks wrong. That is the failure class Epic G exists for, so the
age had to become visible.

**What the daemon can actually observe, established rather than assumed:**

* The core's management API, as this device speaks it (`platform/core-api.ts`), offers `/version`,
  `/proxies` and a delay probe. It carries **no rule-set timestamps**, and it is optional besides —
  `services.clashApi` can be turned off — so an answer depending on it would be absent exactly when
  somebody had turned the management surface down.
* The cache file is the core's own database in the core's own format. It is not parsed here and must
  not be: a layout nobody published is a layout that changes without telling us, and an age read out
  of a guessed one is worse than no age at all.

So the observation is a **file modification time, and nothing else**. For a `local` set the file at
`path` *is* the set, so the age is exact. For a `remote` set the only timestamp is the cache file's,
and that file holds every remote set at once.

### The remote figure is a LOWER bound, and it understates — corrected 2026-09-22

This section said the opposite, in these words: *"it can only overstate an age and never understate
one — the direction that fails safe"*. It was stated confidently, in four places, and it was
inverted. The correction is recorded rather than quietly replaced, because the reasoning is the part
worth keeping.

The cache file's modification time is the instant of the **most recent** write by **any** set in it.
Every individual set was therefore last refreshed at or before that instant, so its true age is **at
least** `now − mtime`. The figure is a floor. Measured: two remote sets sharing a cache written an
hour ago, one of them genuinely thirty days stale — both reported `fresh, 3600s`. **One set
refreshing keeps every other set in the cache looking healthy**, which is exactly the
silent-stale-list failure this whole mechanism exists to catch, surviving inside it.

So a fresh-looking figure on a remote set is **not evidence of freshness**: it is evidence that
*something* in the cache was refreshed. Every sentence produced for a remote set says so — *"at least
4d old — the cache holds every remote set together, so this figure only says something in it was
refreshed then, and this set may be far older"* — and `exact: false` carries the same fact to a
client reading values rather than words. The Routing screen draws it as `≥ 4d` for the same reason.

**The one property that survives, and the only reason the finding is worth having:** if the *lower*
bound already exceeds the threshold, the true age certainly does too. So the overdue finding **never
false-alarms on a remote set; it only misses.** A red answer is always true; a green one is only
"nothing here proves otherwise". That asymmetry is what makes a bound worth comparing at all, and it
is why the threshold can be as tight as three intervals rather than needing slack for a figure that
might be an overestimate. It cannot be one.

The real fix is not a better reading of this file — there is no better reading of it. It is row F7 in
[13-plan](13-plan.md): fetch each remote set here, into its own file, and hand the core a `local` set
pointing at it.

### The clock, and why the answer is sometimes "this cannot be measured"

A modification time is a wall-clock instant and so is `now`. This board has no RTC battery, and the
apply that opens a confirmation window deliberately restarts the time service, so a step of days while
the daemon is running is a designed path. No monotonic reading spans a power cycle, and every remote
set worth asking about was fetched during an earlier boot, so measuring within this boot is not
available either.

This is the snapshot age's shape, and it takes the same answer: **an age is computed only when
`timedatectl` reports `NTPSynchronized=yes`**, and otherwise the report says the age cannot be measured
and why. A reading that failed is a third answer and not a quiet `false`; both refuse to compute. A
timestamp in the future is treated as evidence about the clock rather than as a fresh list, because a
negative age rounds to zero and reads as *refreshed just now*, which is the most reassuring possible
lie here.

### "Unreasonably old" is three of the owner's own intervals

The threshold is `updateIntervalHours × 3` (`MISSED_REFRESHES`), not a constant.

One missed refresh is the designed path — the fallback exists for it — and a finding that fires every
time an uplink blinks is a finding people learn to scroll past, which costs more than it buys. Two is
bad luck. Three in a row is a pattern: the refresh is not working rather than unlucky. Deriving it from
his own number also makes it proportionate — a list refreshed daily is complained about after three
days, one refreshed weekly after three weeks.

**A set with no stated interval gets an age and no verdict**, because the profile says nothing about
how fast it goes stale and a threshold invented for it would be the constant this paragraph avoids.
The consequence of leaving that field empty is therefore written on the control that leaves it empty.

A set no routing rule points at is not judged at all: it is fetched for nobody, and a finding about it
would be one nobody can act on.

### Where it is reported

As a **drift finding**, in the report `core/drift.ts` already makes at boot, after every undo and every
fifteen minutes — because it is that report's own question: the profile says refresh this list every N
hours, and the device holds a copy older than that allows. It therefore reaches the Status screen, the
event ring, `GET /api/drift` and `way drift` without a second mechanism.

Every set in use also has its age on the Routing screen, from `GET /api/rule-sets`, read from the files
at request time rather than out of a report up to fifteen minutes old. A screen showing only the bad
ones could not tell *this list is fine* from *this list was not looked at*, and those must not look
alike.

## A tunnel that connects through another (2026-10-12)

**The question.** A corporate OpenVPN server that the uplink's network cannot complete a session with,
while the same profile connects from abroad — the owner confirmed that by hand. On this device a tunnel
client's own connection always leaves directly: it runs as root, and the 8000 bypass sends root-owned
traffic to the main table so that tunnels never carry their own transport. There was no way to say
"dial this server through Germany".

**What it is.** `OpenVpnConfig.via`, plain OpenVPN only:

| `via` | the client's own connection goes |
|---|---|
| absent | straight out of the uplink, as before |
| `failover` | through whichever alternative the core has selected — and through the next one after a failover |
| a tunnel id | through that tunnel only |

**How.** The core opens a SOCKS listener on `127.0.0.1` for the tunnel (`wf-via-<id>`, a port from the
same allocator as every other local port) with one route rule, first in the list, sending what arrives
there to the selector or to the named tunnel's outbound. The client's configuration gets
`socks-proxy 127.0.0.1 <port>`; OpenVPN 2.6 carries UDP over SOCKS5 UDP ASSOCIATE, and the external VLESS
client's SOCKS inbound accepts UDP (`udp: true`), so a UDP profile works end to end. Loopback traffic is
decided by the `local` table at priority 0, so the 8000 bypass does not interfere. The `remote` lines of
the profile are left alone: the server is the same, only the path to it changes.

**Ordering.** A drop-in for the tunnel's instance (`wf-openvpn@<id>.service.d/50-wayfarer-via.conf`) with
`After=`, `Wants=` and `PartOf=wf-core.service`. Per instance, because ordering written on a template name
does not reach its instances. `PartOf`, so a core restart restarts the client at once instead of leaving
the session to time out on the peer's `ping-restart`. The drop-in is written for every OpenVPN tunnel,
empty when there is no `via`: managed files that stop being planned are not removed, so a file written
only with `via` would keep the dependency after it was taken away. A change to it plans an `install`, so
systemd re-reads the definition before the restart.

**What a failover does to it.** The client's session runs through the selected outbound; when the
selection moves, that path is gone and the client reconnects through the new one.

**Refused, on the field:** a tunnel that is not there, the tunnel itself, a disabled one (it could not
connect at all), a loop of tunnels through each other, and `failover` on a tunnel that is itself a
selectable alternative (selected, it would carry its own connection). `failover` is therefore reserved
as a tunnel id.

**Why not `Cloak + OpenVPN`.** There the server the client dials is the local obfuscation client, and
it is that client's connection that would have to move; it has no proxy setting. The field does not
exist on that entry rather than existing and being ignored.

**Why not policy routing instead.** Routing the server's address into the core for root-owned traffic
would work for any protocol, but it is the shape of the loop this device already lost a day to — a
tunnel's transport captured by the tunnel — and it would need the server's address, which a profile can
give as a name. A listener the client is told about is explicit and has nothing to match.

## A group that connects through another (2026-11-19)

**The question.** The owner asked for a group to connect over another tunnel, the way an OpenVPN tunnel
already could with `config.via`: a feed whose servers are not reachable, or not usable, from the network
the device is on.

**What it is.** `Group.via`, with exactly the value space of `OpenVpnConfig.via` — absent, `failover`, or a
tunnel or group id — and on the group, not on a member: members are written by the refresh, and a setting
on one would be typed over by the next refresh.

**What was found: there are two kinds of member, and they are chained differently.**

* A member **the core runs** (VLESS whose every field the core defines; every Hysteria 2 member — no external
  client is wired for it) is an outbound of the core. The core's own mechanism is the dial field `detour`:
  the outbound gets `"detour": "<target>"`, `wf-selector` for `failover`. Nothing else is opened.
* A member **the external client runs** (VLESS with xhttp, `encryption`, or an HTTP-disguised TCP header) is
  an Xray process, `wf-socks@<member>`, configured in `/etc/wayfarer/socks/<member>.json`, which the core
  reaches as a `socks` outbound on loopback. That process cannot name an outbound of the core, so it is
  given what an OpenVPN tunnel with `via` is given: a SOCKS listener of the core on `127.0.0.1`
  (`wf-via-<group>`), routed by a rule first in the list to the target. In the client's configuration the
  `proxy` outbound gets `streamSettings.sockopt.dialerProxy: "via"`, and a second outbound
  `{"tag": "via", "protocol": "socks", "settings": {"servers": [{"address": "127.0.0.1", "port": <listener>}]}}`
  is added after it. `proxy` stays first, so what arrives on the client's inbound still leaves by it; only
  the client's own connection to its server moves.

Both happen in the catalogue entry, which is handed the group's `via` as `EntryPlanContext.via`
(`detour()` or `listener()`), by `core/emit.ts`. An entry handed it that uses neither is refused there —
`group_member_unusable`, a warning naming the member, and the member is left out of its group — rather than
run straight out of the uplink while the profile says otherwise. Every entry a feed can deliver today uses
one; the check is for an entry added later.

**One listener per group.** Every external member of the group carries the same claim; the core
configuration opens it once (deduplicated by tag) with one rule. Its port comes from the same allocator as
every other local port, so the collision check sees it, and it is asked for **after** the first external
member's own port and only if there is one: a profile without `via` hands out exactly the ports it did
before, and a group whose members all run inside the core claims none. The tag cannot collide with an
OpenVPN tunnel's `wf-via-<id>`: tunnels and groups share one namespace of ids (`duplicate_tunnel_id`).

**Ordering.** None added. `wf-socks@.service` is ordered `Before=wf-core.service` (the core needs the
members' listeners), so a drop-in ordering the client after the core, as OpenVPN's has, would be a cycle.
It is not needed: Xray dials its server per connection, so a connection made while the core is down fails
and the next one, after the core is up, goes through. Assumed from how Xray dials, not measured across a
core restart.

**Health probes take the same path.** The watchdog's probe of a member is a request through the member's
outbound, so it goes through the `detour` or the listener as the member's traffic does. That is the intent:
a member is healthy when it answers the way it is actually used. It also means a dead `via` target makes
every member of the group unhealthy at once, and the group then does what `onUnavailable` says.

**What a failover does to it.** With `failover`, the members' connections run through whichever alternative
is selected; when the selection moves, those connections are on a path that is gone and are re-dialled
through the new one.

**Refused, on the field (`/groups/<i>/via`), by the walk the OpenVPN field already had**, now one walk over
tunnels and groups: a target that is not there, the group itself (`tunnel_via_unknown`), a disabled target
(`tunnel_via_disabled`), `failover` on the group that is the egress (`tunnel_via_itself`: selected, it would
carry its own members' connections), and loops (`tunnel_via_loop`). **`failover` now continues the walk at
the egress**, because that is what the main selector carries. Before, the walk stopped at `failover`, so an
OpenVPN tunnel that was the egress and went through a group that went through `failover` was accepted and
would have carried its own connection; the walk did not follow the one step that closed the loop. A
disabled group is not checked, as a disabled tunnel is not: nothing of it runs.

**The firewall is unchanged.** Loopback traffic is decided by the `local` table at priority 0, and the
core's own connection to the target carries its routing mark, as for an OpenVPN tunnel with `via`. The
golden plan `group-via-failover` shows no change to `wf-firewall` against `tunnels-kill-switch-off`.

**Why the alternatives lost.**

* *One mechanism for both kinds, the listener.* A core outbound could be given `detour` to a `socks`
  outbound pointing at the core's own listener, which routes it on. That is the core dialling itself
  through loopback to reach an outbound it could name directly, a port per group even when nothing runs
  outside the core, and one more hop in every member's health probe.
* *`via` on each member.* The refresh writes members and would drop it; and a feed's nodes reach the same
  servers from the same place, so there is nothing to choose per member.
* *Policy routing of the servers' addresses into the core.* Rejected for OpenVPN for the reasons given in
  "A tunnel that connects through another"; the same reasons hold, and a feed's servers are usually names.

**Verified on hardware, and not.** Verified on the bench board, 2026-11-19, Xray 26.3.27: an Xray client
configured with `sockopt.dialerProxy` and a `socks` outbound to the core's `wf-via-collect-vpn` listener
(127.0.0.1:10800) logged `transport/internet: redirecting request tcp:82.22.50.101:51060 to egress` (the
tag that test gave the outbound) and its connection to the server entered the core on that listener and
left by `wf-selector`. **Not verified on hardware**: the generated configuration as a whole (a group with
`via` has not been applied to a device); a core member with `detour` to `wf-selector` or to a group's
selector; a Hysteria 2 member through a target — QUIC is UDP, so the target must carry UDP, which a SOCKS
member does through UDP ASSOCIATE and an OpenVPN tunnel does natively, but neither is measured here; the
behaviour across a core restart.

## VLESS over xhttp, and a feed fetched during an outage (2026-10-30)

**Symptom.** Every member of the egress group became unreachable from the home uplink and from a
Moscow VPS alike, while each server was up and answered from Germany — blocked on the Russian side.
The owner supplied a second feed as a reserve. Two things stopped it from being used:

1. **The device could not fetch any feed.** The daemon's route is direct (`8000: uidrange 0-0 lookup
   main`), but its name lookups went to the system resolver, which sends every query (`~.`) to the
   core's resolver on `tun0`, which answers through the egress — on `block`. Measured on the bench
   board: `resolvectl query <feed host>` → "does not have any RR"; `resolvectl query -i end0 <feed
   host>` → the address at once; the feed fetched by that address → `200` in 0.15 s. The refresh, the
   one mechanism that could bring new nodes, was disabled by the outage it was meant to end.
   **Decision:** `platform/http.ts` resolves feed hosts through the resolvers the uplinks learned
   (`DNS=` in `/run/systemd/netif/links/*`, which never lists the core's), falling back to the system
   resolver only when none is known. Verified after deploy: the reserve feed refreshed on request,
   3 nodes read. The old feed still fails, with a connect timeout rather than a lookup — its server is
   assumed to be blocked like the nodes; not measured further.

2. **Every node in the reserve feed used `type=xhttp`**, which the parser refused. xhttp exists only in
   the external client (Xray 26.3.27 on the bench), so `network: "xhttp"`, `mode` and `extra` all
   force that carrier, and the generator writes `xhttpSettings` with `extra` parsed as the JSON object
   the client expects (dropped, not written, when it is not one).

**Trap found on the way.** Xray 26.3.27 refuses a VLESS user that has no `encryption` field: "please
add/set "encryption":"none" for every user", exit 23, and the unit restart-loops. The parser drops
`encryption=none` (it is what keeps a plain account on the native carrier), so every external-client
tunnel without post-quantum encryption reached the client with no field. Until now every account
carried by the external client had post-quantum encryption, so it never showed. The generator now
always writes `encryption`, `none` when absent.

**Verified** after switching `policy.egress` to the reserve group: both members' local ports passed
`generate_204` (0.16 s, 0.23 s); from the board as an unprivileged user, i.e. through the tunnel, the
egress address was 185.224.211.163, `generate_204` 204 in 0.19 s, youtube.com 200 in 0.40 s.

**Corrected the same day: node identity names the wrapping.** The feed offered three nodes and the
group held two: two of them share server and port (`5.188.117.151:443`, one TLS, one REALITY — different
services behind one port), and members were matched by protocol + server + port, so one replaced the
other. The reasoning that lost was "an endpoint is a node"; a port is shared by whatever the server
multiplexes on it. `nodeIdentity` is now `protocol://server:port?security=…&type=…`. A member stored
with the older identity is matched by endpoint plus its stored `security` and `network`, keeps its id
(so its outbound tag, unit name and loopback port do not move), and takes the new identity on that
refresh. Verified on the bench: both groups refreshed, every kept member kept its id. The live check of
the original case was not possible: by then the provider's feed offered only its two `:80` nodes, so
the two-on-one-port case is covered by `subscriptions-refresh.test.ts` only.

**Corrected again, 2026-11-01: the path is part of it too.** A new feed offered four nodes as two pairs
on one front each (`95.174.94.144:443`, `213.171.25.107:443`), xhttp over TLS, the pair differing only
in `path` (`…/pl`, `…/de`) — the front picks the exit by path. With the wrapping alone, Germany would
have replaced Poland. The reasoning that lost was the same one a step further out: "endpoint plus
wrapping is a service". `nodeIdentity` now appends `path=…` when the link carries one. A stored member
is matched by the identity its own stored configuration gives under today's rules, which covers both
older formats with one rule.

## A feed in the proxy core's own format (2026-11-07)

**The question.** The `za-stenoy.ru` subscription the bench board's `cryptocat` group follows answers the
same URL two ways, chosen by the `User-Agent`. Measured on 2026-11-07 with `curl`:

| `User-Agent` | Answer |
|---|---|
| `wayfarer` (what `platform/http.ts` sends) | `text/plain`, 844 bytes: base64 of **2** `vless://` links, R2 only |
| `sing-box/1.12.0`, `SFA/1.12.0`, `Hiddify/2.5` | `application/json`, 7001 bytes, identical for all three: a whole client configuration |

The JSON holds **12 nodes** — 4 VLESS (`tcp`, REALITY, `xtls-rprx-vision`) and 8 Hysteria 2 (Salamander
obfuscation, `alpn: ["h3"]`, `server_ports` ranges, `tls.insecure: true`) — and a routing design the link
form cannot express at all:

*Corrected the same day:* this said 16 nodes and 12 Hysteria 2, and so did the first commit of the
catalogue entry. The count was taken from the `urltest` groups, which name the twelve outbounds sixteen
times between them; the parser's test counts the outbounds themselves.

* `route.rules`: sniff; hijack DNS; private addresses direct; **UDP to port 443 rejected**; **all other
  UDP to the selector `🎮 Rapid UDP`**; `route.final` is the selector `🚀 VPN`.
* `🚀 VPN` offers `🇵🇱 Польша · Rapid Авто` and `🇩🇪 Германия · Rapid Авто`, each a `urltest` over the
  country's two VISION nodes and two Hysteria 2 nodes (60 s, tolerance 300 ms).
* `🎮 Rapid UDP` offers the matching `… · Rapid UDP` pair, each a `urltest` over two *other* Hysteria 2
  outbounds and the two VISION nodes (15 s, tolerance 1000 ms).
* `inbounds` (tun, mixed), `dns` with fake IP, `log` and `experimental.cache_file` are a phone's client
  configuration and have nothing to do on a router.

So the link form loses the R1 servers, every Hysteria 2 node and the UDP/TCP split: on this device the
group ran two of twelve nodes with none of the routing.

**What the feed is for**, as stated by its operator on 2026-11-07 (not measured
here): game UDP goes over Hysteria 2 and never shares a QUIC connection with bulk TCP, because datagrams
were lost under load when they did; QUIC on 443 is rejected so browsers fall back to TCP and stay off the
UDP path. The `HY` and `HY-UDP` outbounds of each server are **byte for byte identical and must stay two
outbounds**: in the core every `hysteria2` outbound is its own client with its own QUIC connection, and
that separation is the point.

### Decisions (the owner, 2026-11-07)

* **Parse it ourselves into the catalogue** rather than embedding the feed's outbounds verbatim or running
  a second core with the feed's file. It gives the most control. A second core was the weakest option for
  a measured reason: UDP through a SOCKS hop to a local relay got no answer, 25 of 25 (the DNS table
  above), and UDP is what this feed is for.
* **Mirror what the core itself would do with the file** — nothing added from our side. The one
  exception is the next point, stated as an exception.
* **Choosing a country switches TCP and UDP together.** In the core's JSON these are two independent
  selectors, and with no `default` the UDP one stays on its first option (Poland) whatever is chosen
  for TCP. The operator calls that a gap in the template, not intent: in the Xray-JSON form each
  country is one self-contained configuration, and choosing it switches both. The owner chose the
  intent. This is the one place the device departs from the core's reading of the file.
* **The feed's `urltest` chooses inside a country**, not the watchdog. Note what that means: `urltest`
  picks the lowest probe delay and `tolerance` only holds the current pick; list order is a start, not a
  priority. UDP can settle on VISION if VISION probes faster at the start. That is the core's behaviour,
  which is what was asked for.
* **The feed's rules apply automatically, and only to traffic already given to the group.** They may name
  the feed's own outbounds, `direct` and `reject`; this device's own anchors stay above them.
* **The interface shows what a client shows**: the options of the selector `route.final` names — here
  the two countries. `urltest` groups and nodes are underneath.
* **`tls.insecure`: if the feed states it, follow the feed.** The operator says the Hysteria 2
  certificates are self-signed and the panel cannot hand a sing-box client a pin (`certificate_public_key_sha256`
  in the core is an SPKI hash, not the certificate hash the Xray form pins, so the values would not carry
  over anyway).

### Step 1: Hysteria 2 is a catalogue entry

`TUNNEL_CONFIGS.hysteria2` (`server`, `port`, `serverPorts`, `password`, `obfsPassword`, `serverName`,
`alpn`, `insecure`) and `core/catalogue/hysteria2.ts`, which emits the core's own `hysteria2` outbound —
no binary, no file, no port, no unit, like the proxy entry. The fields were read off the outbound entry in
the measured core schema (`core-schema-sing-box-1.14.0.json`, `/$defs/Outbound/oneOf/6`).

* **`insecure` is marked `subscription`** and no screen draws it. On a person's tunnel it is refused
  (`insecure_outside_feed`): the product still has no switch a person flips to stop checking a server.
  What changed is only that a feed stating the requirement is followed.
* **Salamander is not a field.** It is the only obfuscation the core implements, so a second value could
  only ever be refused; `obfsPassword` present means Salamander.
* **A `hysteria2://` link is still not read**, and its refusal no longer says the product "does not run"
  Hysteria 2, which became false. It says the link form is not read and where the protocol does come from.

### Step 2: the group reads the core's JSON

* **`Group.format`** (`links`, the default when absent, or `sing-box`) is a person's choice, not a
  detection: both are valid answers from one feed, and which one is wanted depends on the feed. A
  `sing-box` group is fetched as `sing-box/<installed core version>` — a panel may pick its template by
  version as well as by name — and an answer that is not the core's JSON changes nothing, because reading
  links there would silently drop the layout the group asked for.
* **`parseSingBoxFeed`** (`packages/protocols/src/sing-box-feed.ts`) keeps every `vless` and `hysteria2`
  outbound as a catalogue configuration, every `selector`/`urltest` with its options in order and its own
  `url`, `interval`, `tolerance`, and the rules it can express (`network`, `port`, `ip_is_private`; route
  or reject). `sniff` and DNS hijacking are what the generated configuration already does for every
  client and are listed as dropped, as are `inbounds`, `dns`, `log` and `experimental`. Anything else is a
  failure with a JSON Pointer into the feed — an unknown outbound type, a transport the catalogue has no
  field for (gRPC's `service_name`, HTTPUpgrade), a rule matching a domain. A key nothing read is reported
  in `ignoredParams`.
* **A member from the JSON is identified by its tag** (`node: "tag:<tag>"`), not by its endpoint. The
  endpoint identity would merge each `HY`/`HY-UDP` pair into one member, which is exactly what the feed
  is built to prevent.
* **`Group.layout`** stores the feed's selectors and rules in this product's ids. The selector
  `route.final` names takes **the group's id**, so the egress, rules and guards name the group exactly as
  before; every other selector keeps its id across refreshes by its feed tag. `Group.preferred` is then
  one of that selector's options.
* **Generated configuration** (`layoutOutbounds`, `layoutRules` in `generate/core-config.ts`): the
  selectors and `urltest` groups as the feed wrote them, and the feed's rules **after every rule of this
  device's own**, so they decide only among traffic that would otherwise reach `route.final`. They are
  written only while the group is the egress; used any other way the group carries traffic without them,
  and the planner says so (`group_feed_rules_unused`). Two additions, both stated: every non-group
  `selector` also offers the fallback (`block` or `direct`), and the watchdog puts it there while the main
  selector is on the fallback — the feed's rules send UDP to that selector past the main one, and it must
  fall back with everything else.
* **Watchdog**: for a layout group it selects no member — the feed's `urltest` groups do — but still
  measures the members, because the egress falls back on "no member healthy" as before. It holds each
  selector where the person's choice puts it (`layoutChoices`: the group's selector on the chosen option,
  every other `selector` on its option for the same country, read as the text before the first ` · ` of
  the feed's names; a selector with no single match is left alone) and closes connections still on
  another option when it moves the group's selector, as for a chosen member.
* **Interface**: a layout group offers its own selector's options ("Connection to use") and folds its
  nodes away under "Nodes underneath".
* **Invariants**: `group_layout_without_group_selector` and `group_layout_dangling_reference` refuse a
  layout the core could not run — the refresh never writes one, an import or an API edit could — and
  layout selector ids join the one namespace of outbound tags (`duplicate_tunnel_id`).

### Verified on the bench board (2026-11-07, 04:12–04:20 MSK)

Deployed `05c363f`; the group `cryptocat` was given the feed's URL and `format: sing-box`, applied (`hot`,
nothing to do), then refreshed on request: *12 node(s) offered; selectors or rules changed*, 12 members
added, the 4 xhttp members of the previous feed removed, applied as a `service` change. The previous
`preferred: cryptocat-2` was a member of the old feed and was dropped with the note, as designed.

* **The core runs it as the feed wrote it.** `/etc/wayfarer/core/config.json`: 8 `hysteria2` and 4 `vless`
  outbounds for the group; `cryptocat` a selector over the two "Rapid Авто" urltests; the UDP selector over
  the two "Rapid UDP" urltests plus `block`; urltests at `15s`/1000 and `60s`/300; the last three route
  rules `ip_is_private → direct`, `udp:443 → reject`, `udp → <UDP selector>`. The core started cleanly, no
  warnings in its journal.
* **UDP and TCP take different nodes.** `GET /connections` on the core: 67 TCP connections on
  `🇵🇱 R1 · HY` through "Польша · Rapid Авто" → `cryptocat` → `wf-selector`; UDP to port 3478 on
  `🇵🇱 R2 · HY-UDP` through "Польша · Rapid UDP" → the UDP selector, past the main selector; UDP to
  18020–18039 `direct` — the Hysteria 2 client's own port hopping to the server. Note what urltest chose for
  TCP: an HY node, not VISION. That is its lowest-delay rule, not the list order, as recorded above.
* **Choosing a country moves both.** `preferred` set to "Германия · Rapid Авто" and applied (`hot`): within
  one watchdog round `cryptocat` was on it and the UDP selector on "Германия · Rapid UDP", and all 19 open
  connections of the group were on `🇩🇪 R1 · HY`. Set back to Poland the same way, both selectors returned.
* **End to end from a client on the access point**: `api.ipify.org` 200 in 0.31 s (exit `81.27.103.1`; a STUN
  binding over UDP saw the same address), `generate_204` 204 in 0.24 s, `youtube.com` 200 in 0.42 s.
