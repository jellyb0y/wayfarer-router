/**
 * Signing in to a network that asks for it, from the device in the reader's hand.
 *
 * Draws nothing unless the network wants a sign-in or one is under way: on every other day this card
 * would be a line about something that is not happening.
 *
 * ## Why the tab is opened before the device has answered
 *
 * A browser lets a page open a tab only inside the tap itself, and the address is known a second later. So
 * an empty tab is opened at once and sent on when the answer arrives, or closed when it is a refusal. If
 * the browser gave no tab, the link in the card does the same with one more tap.
 *
 * The page is the network's, not ours: it opens as itself, in its own tab, with no handle back to this
 * one. It is never drawn inside the panel, which holds a session that can reconfigure the device.
 */
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiFailure, api, type PortalResponse } from '../lib/api.ts';
import { t } from '../lib/i18n.ts';
import { Card, LongValue, RowList } from './ui/index.tsx';

/** The device looks every three seconds while a window is open; there is nothing newer to be had. */
const OPEN_POLL_MS = 3_000;
const IDLE_POLL_MS = 15_000;
const SHOWN = 5;

export function PortalCard(): ReactElement | null {
  const client = useQueryClient();
  const portal = useQuery({
    queryKey: ['portal'],
    queryFn: api.portal,
    refetchInterval: (query) => (query.state.data?.window == null ? IDLE_POLL_MS : OPEN_POLL_MS),
    // The person is in the other tab while this one has something to notice.
    refetchIntervalInBackground: true,
  });
  const [failure, setFailure] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const wasOpen = useRef(false);
  const data = portal.data;
  const isOpen = data?.window != null;

  useEffect(() => {
    if (data === undefined) return;
    if (wasOpen.current && !isOpen && data.state === 'online') setDone(true);
    if (isOpen) setDone(false);
    wasOpen.current = isOpen;
  }, [data, isOpen]);

  const settled = {
    retry: false,
    onSuccess: (next: PortalResponse) => {
      setFailure(null);
      client.setQueryData(['portal'], next);
    },
    onError: (error: unknown) => {
      setFailure(error instanceof ApiFailure ? error.error.message : String(error));
      void portal.refetch();
    },
  };
  const open = useMutation({ mutationFn: api.portalOpen, ...settled });
  const allow = useMutation({ mutationFn: api.portalAllow, ...settled });
  const close = useMutation({ mutationFn: api.portalClose, ...settled });

  if (data === undefined || (data.state !== 'sign-in' && !isOpen && !done && failure === null)) return null;
  return (
    <PortalControl
      portal={data}
      busy={open.isPending || allow.isPending || close.isPending}
      done={done}
      failure={failure}
      onOpen={() => {
        const tab = window.open('about:blank', '_blank');
        if (tab !== null) tab.opener = null;
        open.mutate(undefined, {
          onSuccess: (next) => {
            const url = pageAddress(next.signInUrl);
            if (tab === null) return;
            if (url === null) tab.close();
            else tab.location.replace(url);
          },
          onError: () => tab?.close(),
        });
      }}
      onAllow={(host) => allow.mutate(host)}
      onClose={() => close.mutate()}
    />
  );
}

/** The card with no data of its own, so the 360 px bench can draw each state. */
export function PortalControl({
  portal,
  busy,
  done,
  failure,
  onOpen,
  onAllow,
  onClose,
}: {
  portal: PortalResponse;
  busy: boolean;
  done: boolean;
  failure: string | null;
  onOpen(): void;
  onAllow(host: string): void;
  onClose(): void;
}): ReactElement {
  const url = pageAddress(portal.signInUrl);
  const open = portal.window;
  return (
    <Card title={t('portal.title')}>
      {failure ? <p className="note bad">{failure}</p> : null}
      {done && open === null ? <p className="pill ok">{t('portal.done')}</p> : null}
      {open === null && portal.state === 'sign-in' ? (
        <>
          <p>{t('portal.needed')}</p>
          <button type="button" className="consequential" onClick={onOpen} disabled={busy}>
            <span className="consequential-title">{busy ? t('portal.opening') : t('portal.open')}</span>
            <span className="consequential-text">{t('portal.openConsequence')}</span>
          </button>
        </>
      ) : null}
      {open === null ? null : (
        <>
          <p>{t('portal.waiting')}</p>
          <dl className="row-fields">
            <div className="row-field">
              <dt>{t('portal.device')}</dt>
              <dd>{open.client}</dd>
            </div>
            <div className="row-field">
              <dt>{t('portal.left')}</dt>
              <dd>{`${String(Math.floor(open.secondsRemaining / 60))}:${String(open.secondsRemaining % 60).padStart(2, '0')}`}</dd>
            </div>
          </dl>
          <div className="row-actions">
            {url === null ? null : (
              <a className="button" href={url} target="_blank" rel="noopener noreferrer">
                {t('portal.page')}
              </a>
            )}
            <button type="button" onClick={onClose} disabled={busy}>
              {t('portal.stop')}
            </button>
          </div>
          {open.refused.length === 0 ? null : (
            <>
              <p className="muted">{t('portal.refused')}</p>
              <RowList
                rows={open.refused.slice(0, SHOWN).map((entry) => ({
                  id: entry.host,
                  // The name is a value and not the title: a title does not shorten, and a name runs to 253 characters.
                  title: t(entry.onPage ? 'portal.onPage' : 'portal.asked'),
                  fields: [{ label: t('portal.name'), value: <LongValue value={entry.host} /> }],
                  actions: (
                    <button type="button" onClick={() => onAllow(entry.host)} disabled={busy} aria-label={`${t('portal.allow')} ${entry.host}`}>
                      {t('portal.allow')}
                    </button>
                  ),
                }))}
                empty=""
              />
            </>
          )}
        </>
      )}
    </Card>
  );
}

/** The network chose this address, so only what a page can be reached by becomes a link. */
function pageAddress(value: string | null): string | null {
  if (value === null) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}
