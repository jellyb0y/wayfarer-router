/**
 * Asking one resolver for one name.
 *
 * Here because a query leaves the process for a socket, and only this layer knows a network exists. The
 * resolver is named by the caller rather than taken from the system configuration: the question is
 * always "does the resolver a client is handed answer", and the device's own resolver is a different
 * one (`/etc/resolv.conf` points at systemd-resolved, which clients never see).
 */

import { Resolver } from 'node:dns/promises';

/**
 * Whether a resolver answers at all, for a name it cannot have cached.
 *
 * Not `resolveWith`: that one wants an address, and the question here is one step earlier. A name that
 * does not exist is answered — `ENOTFOUND`, `ENODATA` — and an answer of any kind is a resolver that
 * works. Only a timeout, a refusal or a server failure is not one.
 */
export async function askResolver(
  server: string,
  host: string,
  timeoutMs: number,
): Promise<{ answered: boolean; detail: string; ms: number }> {
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  resolver.setServers([server]);
  const started = performance.now();
  const took = (): number => Math.round(performance.now() - started);
  try {
    await resolver.resolve4(host);
    return { answered: true, detail: 'answered', ms: took() };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    const detail = typeof code === 'string' ? code : String(error);
    return { answered: detail === 'ENOTFOUND' || detail === 'ENODATA', detail, ms: took() };
  } finally {
    resolver.cancel();
  }
}

export async function resolveWith(server: string, host: string, timeoutMs: number): Promise<{ ok: boolean; detail: string }> {
  // One try: the caller retries on its own cadence, and the runtime's default of four tries with a
  // growing timeout would turn one failed check into twenty seconds.
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  resolver.setServers([server]);
  try {
    const addresses = await resolver.resolve4(host);
    return addresses.length > 0
      ? { ok: true, detail: `${host} is ${addresses[0]!}` }
      : { ok: false, detail: 'the answer held no address' };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    return { ok: false, detail: typeof code === 'string' ? code : String(error) };
  } finally {
    resolver.cancel();
  }
}
