/**
 * The sign-in card: what reaches the device, and what a network's own address may and may not do here.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { PortalResponse } from '../lib/api.ts';
import { PortalCard } from './PortalSignIn.tsx';

const WANTED: PortalResponse = {
  state: 'sign-in',
  detail: 'the network answers with its own page',
  uplink: 'wfwan0',
  signInUrl: 'http://login.example/start?session=1',
  checkedSecondsAgo: 1,
  window: null,
};
const OPEN: PortalResponse = {
  ...WANTED,
  window: { client: '10.44.0.120', secondsRemaining: 599, allowed: ['login.example'], refused: [{ host: 'cdn.example', onPage: true, asked: 0 }] },
};

function mount(initial: PortalResponse, answers: { open?: () => Response } = {}) {
  const sent: { url: string; body: string | null }[] = [];
  const state = { now: initial };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.method === 'POST') sent.push({ url, body: typeof init.body === 'string' ? init.body : null });
    if (url.endsWith('/open')) return answers.open?.() ?? json((state.now = OPEN));
    return json(state.now);
  });
  const tab = { opener: window as unknown, closed: false, location: { replace: vi.fn() }, close: vi.fn() };
  const opened = vi.spyOn(window, 'open').mockReturnValue(tab as unknown as Window);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <PortalCard />
    </QueryClientProvider>,
  );
  return { sent, state, tab, opened, client, view, json };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('signing in to a network', () => {
  it('is not on the screen when nothing is in the way', async () => {
    const { client, view } = mount({ ...WANTED, state: 'online', signInUrl: null });
    await waitFor(() => expect(client.getQueryData(['portal'])).toBeTruthy());
    expect(view.container.textContent).toBe('');
  });

  it('opens the network’s page in its own tab, with no handle back to the panel', async () => {
    const { sent, tab, opened } = mount(WANTED);
    fireEvent.click(await screen.findByRole('button', { name: /^Sign in/ }));
    // Inside the tap: a tab opened after an answer arrives is a tab the browser blocks.
    expect(opened).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(tab.location.replace).toHaveBeenCalledWith('http://login.example/start?session=1'));
    expect(tab.opener).toBeNull();
    expect(sent.map((entry) => entry.url)).toEqual(['/api/portal/open']);

    const link = await screen.findByRole('link', { name: 'Open sign-in page' });
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(screen.getByText('9:59')).toBeTruthy();
  });

  it('closes the empty tab and shows the reason when the device refuses', async () => {
    const refusal = new Response(JSON.stringify({ error: { code: 'not_an_access_point_client', message: 'Not from the access point.' } }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    });
    const { tab } = mount(WANTED, { open: () => refusal });
    fireEvent.click(await screen.findByRole('button', { name: /^Sign in/ }));
    await screen.findByText('Not from the access point.');
    expect(tab.close).toHaveBeenCalled();
    expect(tab.location.replace).not.toHaveBeenCalled();
  });

  it('never turns an address that is not a page into a link', async () => {
    mount({ ...OPEN, signInUrl: 'javascript:alert(document.cookie)' });
    await screen.findByRole('button', { name: 'Stop' });
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('allows one name at a time, by the name on its own button', async () => {
    const { sent } = mount(OPEN);
    fireEvent.click(await screen.findByRole('button', { name: 'Allow cdn.example' }));
    await waitFor(() => expect(sent).toEqual([{ url: '/api/portal/allow', body: '{"host":"cdn.example"}' }]));
  });

  it('says so once the network lets traffic through', async () => {
    const { state, client } = mount(OPEN);
    await screen.findByRole('button', { name: 'Stop' });
    state.now = { ...WANTED, state: 'online', signInUrl: null };
    await client.refetchQueries({ queryKey: ['portal'] });
    await screen.findByText(/^Signed in/);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
