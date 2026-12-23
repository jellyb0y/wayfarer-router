#!/bin/sh
# Signing in to a network, against a real kernel: `test/netns/captive-portal.sh` from apps/daemon.
#
# Not part of `test`: it needs Linux network namespaces, so it runs in a privileged container (Docker). The
# unit tests hold the decisions; this holds what they cannot — that the generated ruleset, the mark, the
# policy rule and the table together let one client reach one page and nothing else.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/../../../.." && pwd)
# WAYFARER_NETNS_IMAGE names an image that already has node 22, nft, ip and curl, for a machine with no registry.
image=${WAYFARER_NETNS_IMAGE:-}
if [ -z "$image" ]; then
  image=wayfarer-netns
  printf 'FROM node:22-trixie-slim\nRUN apt-get update -qq && apt-get install -y -qq --no-install-recommends nftables iproute2 curl >/dev/null\n' |
    docker build -q -t "$image" - >/dev/null
fi
exec docker run --rm --privileged --network none -v "$repo:/repo:ro" -w /repo/apps/daemon "$image" \
  node --experimental-strip-types --disable-warning=ExperimentalWarning test/netns/captive-portal.ts
