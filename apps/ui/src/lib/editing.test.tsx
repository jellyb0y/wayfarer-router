/**
 * Saving a profile, as the pending bar sees it (`lib/editing.ts`).
 */
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

import { profileApi } from './api.ts';
import { useDraft } from './draft.ts';
import { useProfileEditing } from './editing.ts';

afterEach(() => {
  cleanup();
  useDraft.getState().clear();
  vi.restoreAllMocks();
});

function open() {
  // What the device answers before and after: a stored secret looks the same whatever it holds.
  vi.spyOn(profileApi, 'get').mockImplementation(async () => ({ document: { tunnels: [{ profile: { $set: true } }] }, missingSecrets: [] }) as never);
  vi.spyOn(profileApi, 'dryRun').mockResolvedValue({ empty: true } as never);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook(() => useProfileEditing('p1'), { wrapper });
}

it('a secret replaced by another is no longer pending once it is saved', async () => {
  const save = vi.spyOn(profileApi, 'save').mockResolvedValue({} as never);
  const { result } = open();
  await waitFor(() => expect(useDraft.getState().draft).not.toBeNull());
  act(() => useDraft.getState().set('/tunnels/0/profile', 'new file'));
  expect(result.current.changes).toHaveLength(1);
  act(() => result.current.save.mutate());
  await waitFor(() => expect(result.current.changes).toHaveLength(0));
  expect(save).toHaveBeenCalledWith('p1', { tunnels: [{ profile: 'new file' }] });
});

it('an edit made while the save was in flight stays pending', async () => {
  let finish = (): void => undefined;
  vi.spyOn(profileApi, 'save').mockImplementation(() => new Promise((resolve) => { finish = () => resolve({} as never); }));
  const { result } = open();
  await waitFor(() => expect(useDraft.getState().draft).not.toBeNull());
  act(() => useDraft.getState().set('/tunnels/0/profile', 'first'));
  act(() => result.current.save.mutate());
  await waitFor(() => expect(profileApi.save).toHaveBeenCalled());
  act(() => useDraft.getState().set('/tunnels/0/profile', 'second'));
  await act(async () => { finish(); await new Promise((resolve) => setTimeout(resolve, 30)); });
  expect(result.current.changes).toHaveLength(1);
});
