/**
 * **Groups**: a subscription, and the nodes it offers, chosen among by the device.
 *
 * Since schema 9 a subscription is not a source of separate tunnels; it is a group. Its members are
 * exactly what the feed offers now — a node the provider withdraws leaves, a node it adds joins — and the
 * watchdog keeps the group's traffic on one healthy member and moves it to the best other one when that
 * member fails. So the members are shown here and **edited nowhere**: every field of a member is the
 * feed's, and a control over one would be typed over by the next refresh.
 *
 * What a person decides about a group is the same as about a tunnel: its name, whether it is in use,
 * what it carries (resources), what happens when nothing in it works, and its resolver. Whether it carries
 * everything else is the egress choice on the policy card, made once.
 *
 * ## It is not the paste-a-link control, and it must not read like it
 *
 * The VLESS editor takes a link and fills one tunnel, once, here and now. A group is stored and re-read,
 * and every refresh replaces its members. The two never share a word: one *fills from a link*, the other
 * is *a feed*.
 */
import type { ReactElement } from 'react';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiFailure, api, type GroupRefreshResult } from '../../lib/api.ts';
import { readAt, useDraft } from '../../lib/draft.ts';
import { Card, CheckField, Fold, NumberField, SecretField, SelectField, TextField } from '../ui/index.tsx';
import { CarrierFields } from './common.tsx';
import { TunnelTest } from './test.tsx';

type Group = Record<string, unknown>;

export function Groups({ document }: { document: Record<string, unknown> }): ReactElement {
  const draft = useDraft();
  const groups = (readAt(document, '/groups') as Group[] | undefined) ?? [];
  const tunnels = (readAt(document, '/tunnels') as Group[] | undefined) ?? [];

  // The watchdog's last reading of each member: healthy or not, and which one each group is on.
  const observers = useQuery({ queryKey: ['observers'], queryFn: api.observers, refetchInterval: 30_000 });
  const looked = observers.data?.observers?.find((observer) => observer.name === 'tunnel-watchdog')?.lastLooked;
  const readings = new Map((looked?.items ?? []).map((item) => [item.subject, item]));

  const add = (): void => {
    // One namespace with tunnels and members: the id becomes the group's selector tag.
    const taken = new Set([...groups, ...tunnels].map((entry) => String(entry['id'])));
    let counter = groups.length + 1;
    while (taken.has(`group-${counter}`)) counter += 1;
    draft.set('/groups', [
      ...groups,
      { id: `group-${counter}`, name: `Group ${counter}`, enabled: true, refreshHours: 1, onUnavailable: 'block', members: [] },
    ]);
  };

  return (
    <Card title="Groups">
      {groups.length === 0 ? (
        <p className="muted">No groups. A group is a subscription: its members are the nodes the feed offers.</p>
      ) : (
        <p className="muted">
          Members follow the feed on every refresh. Each group uses one healthy member and moves to the best other one when it fails.
        </p>
      )}

      {/* The list is the control for `/groups`: adding and removing write that position whole. */}
      <ol className="tunnel-list" data-pointer="/groups">
        {groups.map((group, index) => {
          const id = String(group['id']);
          const members = (group['members'] as Group[] | undefined) ?? [];
          const last = group['lastRefresh'] as Record<string, unknown> | undefined;
          const preferred = typeof group['preferred'] === 'string' ? group['preferred'] : null;
          /*
           * A feed in the proxy core's JSON brings its own layout, and then what a person chooses is what a
           * client shows for it: the options of the group's own selector (the feed's `route.final`) — on
           * the bench, two countries. Its urltest groups choose among the nodes, so the nodes are folded
           * away below rather than offered as choices. The owner's words: "only what lies in the
           * subscription is shown; the rest is under the hood".
           */
          const layout = group['layout'] as { selectors?: Group[] } | undefined;
          const own = layout?.selectors?.find((selector) => selector['id'] === id);
          const optionName = (ref: string): string =>
            String(
              layout?.selectors?.find((selector) => selector['id'] === ref)?.['name'] ??
                members.find((member) => member['id'] === ref)?.['name'] ??
                ref,
            );

          return (
            <li key={id} className="tunnel-item">
              <div className="row-head">
                <span className="row-title">{String(group['name'] ?? id)}</span>
                <span className="row-badge pill">{group['enabled'] === false ? 'Off' : `${members.length} member(s)`}</span>
              </div>

              <dl className="row-fields">
                <div className="row-field">
                  <dt>Last read</dt>
                  {/*
                    * Three states, and the empty one is a sentence rather than a blank. "Never read
                    * here" is a fact about this device; a profile carried from another board arrives
                    * honest about it, and a dash would read as a failure nobody reported.
                    */}
                  <dd>
                    {last === undefined
                      ? 'Never, on this device'
                      : `${String(last['at'])} · ${last['ok'] === true ? `${String(last['nodeCount'])} offered` : String(last['detail'])}`}
                  </dd>
                </div>
              </dl>

              {/*
                * The choice is an edit like any other and takes effect when applied; the watchdog then
                * moves the group within a round. "In use" stays the watchdog's reading, so a choice it
                * had to leave because the member stopped answering shows as chosen but not in use.
                */}
              {own !== undefined ? (
                <SelectField
                  pointer={`/groups/${index}/preferred`}
                  label="Connection to use"
                  value={preferred}
                  options={((own['options'] as string[] | undefined) ?? []).map((option) => ({ value: option, title: optionName(option) }))}
                  absent={{ title: 'The feed’s default', write: undefined }}
                  help="As the feed offers them. The feed itself picks the node inside each one; choosing one moves its UDP side as well."
                />
              ) : (
                <SelectField
                  pointer={`/groups/${index}/preferred`}
                  label="Member to use"
                  value={preferred}
                  options={members.map((member) => ({ value: String(member['id']), title: String(member['name'] ?? member['id']) }))}
                  absent={{ title: 'The healthiest one (the device chooses)', write: undefined }}
                  help="A chosen member is kept while it answers at all; if it stops answering, the device uses another and comes back to it."
                />
              )}

              {own !== undefined ? (
                <Fold summary={`Nodes underneath (${String(members.length)})`}>
                  <ul className="member-list">
                    {members.map((member) => {
                      const memberId = String(member['id']);
                      const reading = readings.get(memberId);
                      return (
                        <li key={memberId}>
                          {String(member['name'] ?? member['id'])}
                          <span className={reading?.state === 'healthy' ? 'ok' : 'muted'}>
                            {' · '}
                            {reading === undefined ? 'not measured yet' : reading.state}
                          </span>
                          <TunnelTest subject={{ groupId: id, memberId }} />
                        </li>
                      );
                    })}
                  </ul>
                </Fold>
              ) : null}

              <ul className="member-list" hidden={own !== undefined}>
                {members.map((member) => {
                  const memberId = String(member['id']);
                  const reading = readings.get(memberId);
                  const selected = reading?.note?.includes('selected') === true;
                  return (
                    <li key={memberId}>
                      {String(member['name'] ?? member['id'])}
                      <span className="muted"> · {String(member['node'] ?? '')}</span>
                      <span className={reading?.state === 'healthy' ? 'ok' : 'muted'}>
                        {' · '}
                        {reading === undefined ? 'not measured yet' : reading.state}
                        {selected ? ', in use' : ''}
                        {preferred === memberId ? ', chosen' : ''}
                      </span>
                      {preferred === memberId ? null : (
                        <button type="button" title="Keep this group on this member. Takes effect when applied." onClick={() => draft.set(`/groups/${index}/preferred`, memberId)}>
                          Use this
                        </button>
                      )}
                      <TunnelTest subject={{ groupId: id, memberId }} />
                    </li>
                  );
                })}
                {members.length === 0 ? <li className="muted">None yet: the next refresh fills them from the feed.</li> : null}
              </ul>

              <div className="row-actions">
                <GroupRefresh id={id} />
                <button type="button" onClick={() => draft.set('/groups', groups.filter((_unused, other) => other !== index))}>
                  Remove
                </button>
              </div>

              <Fold summary="Edit">
                <TextField pointer={`/groups/${index}/name`} label="Name" value={group['name']} />
                {/*
                  * A credential, and marked as one in the schema because the token is usually inside
                  * the URL itself rather than beside it. Shown as a state and replaced, never printed.
                  */}
                <SecretField
                  pointer={`/groups/${index}/url`}
                  label="Feed address"
                  value={group['url']}
                  help="Usually carries your account token inside it, so it is kept and shown the way a password is."
                />
                {/*
                  * The question decides the answer: a panel picks what to send by the agent it is asked
                  * as. Links are what this device has always read; the core's JSON brings the feed's own
                  * selectors and rules (measured on the bench feed: 2 nodes as links, 12 and its routing
                  * as JSON). Not detected, because both are valid answers from one feed.
                  */}
                <SelectField
                  pointer={`/groups/${index}/format`}
                  label="Feed format"
                  value={typeof group['format'] === 'string' ? group['format'] : null}
                  options={[{ value: 'sing-box', title: 'The proxy core’s JSON (sing-box), with the feed’s own routing' }]}
                  absent={{ title: 'Links (vless://)', write: undefined }}
                  help="Takes effect at the next refresh. A feed whose nodes are all xhttp has nothing to put in the core’s JSON; keep it on links."
                />
                <CheckField
                  pointer={`/groups/${index}/enabled`}
                  label="In use"
                  checked={group['enabled'] !== false}
                  help="Turned off, none of its members runs and it is not refreshed; the settings are kept."
                />
                <NumberField
                  pointer={`/groups/${index}/refreshHours`}
                  label="Re-read every"
                  value={group['refreshHours']}
                  min={0}
                  max={720}
                  help="Hours; zero means only when you ask."
                />
                {/*
                  * What the members' own connections go through, offered the way an OpenVPN tunnel's is:
                  * the egress, or another enabled tunnel or group of the draft. The daemon refuses a
                  * disabled one, the group itself, or a loop, on the field.
                  */}
                <SelectField
                  pointer={`/groups/${index}/via`}
                  label="Connect"
                  value={typeof group['via'] === 'string' ? group['via'] : null}
                  options={[
                    { value: 'failover', title: 'Through the egress' },
                    ...[...groups.filter((other) => other['id'] !== id), ...tunnels]
                      .filter((other) => other['enabled'] !== false)
                      .map((other) => ({ value: String(other['id']), title: `Through ${String(other['name'] ?? other['id'])}` })),
                  ]}
                  absent={{ title: 'Directly', write: undefined }}
                  help="For a feed whose servers cannot be reached from here. Every member connects this way, and so do its health checks."
                />
                <CarrierFields base={`/groups/${index}`} carrier={group} />
              </Fold>
            </li>
          );
        })}
      </ol>

      <div className="row-actions">
        <button type="button" onClick={add}>
          Add a group
        </button>
      </div>
    </Card>
  );
}

/**
 * "Refresh now": the same refresh the timer does, asked for. `refreshHours: 0` promised "only when you
 * ask", and until this button there was no way to ask.
 *
 * It acts on the **stored** group of the **active** profile, not on this draft: a refresh is a write the
 * device makes to its own configuration. With unsaved or unapplied edits the device holds the change and
 * says so, and the answer is shown in its own words rather than reworded.
 *
 * Parameters a link carried and nothing read are listed, because that is the only place a person learns
 * that a member is configured without something its server may require.
 */
function GroupRefresh({ id }: { id: string }): ReactElement {
  const queries = useQueryClient();
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string; ignored: GroupRefreshResult['ignoredParams'] } | null>(null);
  const refresh = useMutation({
    mutationFn: () => api.refreshGroup(id),
    retry: false,
    onSuccess: (answer) => {
      setOutcome({ ok: answer.ok, text: answer.message, ignored: answer.ignoredParams });
      void queries.invalidateQueries();
    },
    onError: (error: unknown) => {
      const text = error instanceof ApiFailure ? error.error.message : error instanceof Error ? error.message : String(error);
      setOutcome({ ok: false, text, ignored: [] });
    },
  });
  return (
    <>
      <button
        type="button"
        title="Reads the feed now and applies what changed, when it can without a confirmation."
        disabled={refresh.isPending}
        onClick={() => {
          setOutcome(null);
          refresh.mutate();
        }}
      >
        {refresh.isPending ? 'Refreshing…' : 'Refresh now'}
      </button>
      {outcome === null ? null : (
        <div role="status">
          <p className={outcome.ok ? 'note' : 'note bad'}>{outcome.text}</p>
          {outcome.ignored.length === 0 ? null : (
            <p className="note bad">
              Link parameters this device does not use:{' '}
              {outcome.ignored.map((entry) => `${entry.node} (${entry.params.join(', ')})`).join('; ')}. A server that
              requires one of them will not accept the connection.
            </p>
          )}
        </div>
      )}
    </>
  );
}
