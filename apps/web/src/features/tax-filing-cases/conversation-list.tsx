'use client';

import { useId, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import type { ConversationListController } from './list-controller';
import type { ConversationListLabels } from './list-contracts';
import { CaseReference } from './case-reference';
import './conversation-list.css';

/** Module content only. The parent owns admission, navigation and session events. */
export function CaseConversationList({ controller, labels, workflowStates, unknownStatus, onSelect,
  presentation = 'standalone', selectedId, headingLevel = 2, disabled = false, onRefresh }: {
  controller: ConversationListController; labels: ConversationListLabels;
  workflowStates: Record<string, string>; unknownStatus: string; onSelect: (taxFilingCaseId: string) => void;
  presentation?: 'standalone' | 'inbox'; selectedId?: string; headingLevel?: 1 | 2;
  disabled?: boolean; onRefresh?: () => void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const heading = useId();
  function select(id: string) {
    const current = controller.getSnapshot();
    if (!disabled && current.phase === 'ready' && current.rows.some(row => row.id === id)) onSelect(id);
  }
  const Heading = headingLevel === 1 ? 'h1' : 'h2';
  return <section className="case-conversation-list" data-presentation={presentation} aria-labelledby={heading} aria-busy={state.phase === 'loading'}>
    <header className="case-conversation-list-heading">
      <div><Heading id={heading}>{presentation === 'inbox' ? labels.title : state.scope === 'staff' ? labels.assignedTitle : labels.title}</Heading><p>{presentation === 'inbox' && state.scope === 'staff' ? labels.assignedTitle : labels.description}</p></div>
      {state.phase !== 'concealed' && <Button variant="secondary" disabled={disabled || state.phase === 'loading'}
        onClick={() => { if (!disabled) { if (onRefresh) onRefresh(); else void controller.firstPage(); } }}>{labels.refresh}</Button>}
    </header>
    {state.phase === 'loading' || state.phase === 'idle' ? <p role="status">{labels.loading}</p>
      : state.phase === 'concealed' ? <p role="status">{labels.concealed}</p>
        : state.notice ? <p role="alert">{labels.notices[state.notice]}</p>
          : state.phase === 'unavailable' ? <p role="status">{labels.notices.accessLost}</p>
            : state.rows.length === 0 ? <p role="status">{labels.empty}</p>
              : <ul className="case-conversation-list-rows">{state.rows.map(row => {
                const details = <><span className="case-conversation-list-details">
                    <strong>{labels.taxYear} {row.taxYear}</strong>
                    <span className="case-conversation-list-status">{workflowStates[row.workflowState] ?? unknownStatus}</span>
                    <span className="case-conversation-list-reference"><span className='filing-case-visually-hidden'>{labels.caseReference}: </span><CaseReference value={row.id} /></span>
                  </span>
                  <span className="case-conversation-list-primary">
                    <span>{labels.primarySupport}</span>
                    {row.primarySupport ? <><strong>{row.primarySupport.fullName ?? labels.missingName}</strong>
                      <span>{row.primarySupport.role === 'founder' ? labels.founder : labels.staff}</span></>
                      : <strong>{labels.noPrimarySupport}</strong>}
                  </span></>;
                return <li key={row.id}>{presentation === 'inbox' ?
                  <button type='button' className='case-conversation-list-row' disabled={disabled}
                    aria-current={selectedId === row.id ? 'page' : undefined} onClick={() => select(row.id)}>{details}</button>
                  : <>{details}<Button variant="secondary" disabled={disabled} aria-label={`${labels.open}: ${row.taxYear} (${row.id})`}
                    onClick={() => select(row.id)}>{labels.open}</Button></>}
                </li>;
              })}</ul>}
    {state.phase === 'ready' && state.nextCursor && <Button variant="secondary" disabled={disabled}
      onClick={() => { void controller.nextPage(); }}>{labels.nextPage}</Button>}
  </section>;
}
