'use client';

import { useId, useSyncExternalStore } from 'react';
import { Button } from '@/components/controls/button';
import type { ConversationListController } from './list-controller';
import type { ConversationListLabels } from './list-contracts';
import './conversation-list.css';

/** Module content only. The parent owns admission, navigation and session events. */
export function CaseConversationList({ controller, labels, workflowStates, unknownStatus, onSelect }: {
  controller: ConversationListController; labels: ConversationListLabels;
  workflowStates: Record<string, string>; unknownStatus: string; onSelect: (taxFilingCaseId: string) => void;
}) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const heading = useId();
  function select(id: string) {
    const current = controller.getSnapshot();
    if (current.phase === 'ready' && current.rows.some(row => row.id === id)) onSelect(id);
  }
  return <section className="case-conversation-list" aria-labelledby={heading} aria-busy={state.phase === 'loading'}>
    <header className="case-conversation-list-heading">
      <div><h2 id={heading}>{state.scope === 'staff' ? labels.assignedTitle : labels.title}</h2><p>{labels.description}</p></div>
      {state.phase !== 'concealed' && <Button variant="secondary" disabled={state.phase === 'loading'}
        onClick={() => { void controller.firstPage(); }}>{labels.refresh}</Button>}
    </header>
    {state.phase === 'loading' || state.phase === 'idle' ? <p role="status">{labels.loading}</p>
      : state.phase === 'concealed' ? <p role="status">{labels.concealed}</p>
        : state.notice ? <p role="alert">{labels.notices[state.notice]}</p>
          : state.phase === 'unavailable' ? <p role="status">{labels.notices.accessLost}</p>
            : state.rows.length === 0 ? <p role="status">{labels.empty}</p>
              : <ul className="case-conversation-list-rows">{state.rows.map(row => <li key={row.id}>
                <div className="case-conversation-list-details">
                  <strong>{labels.taxYear} {row.taxYear}</strong>
                  <span>{labels.status}: {workflowStates[row.workflowState] ?? unknownStatus}</span>
                  <span className="case-conversation-list-reference">{labels.caseReference}: {row.id}</span>
                </div>
                <div className="case-conversation-list-primary">
                  <span>{labels.primarySupport}</span>
                  {row.primarySupport ? <><strong>{row.primarySupport.fullName ?? labels.missingName}</strong>
                    <span>{row.primarySupport.role === 'founder' ? labels.founder : labels.staff}</span></>
                    : <strong>{labels.noPrimarySupport}</strong>}
                </div>
                <Button variant="secondary" aria-label={`${labels.open}: ${row.taxYear} (${row.id})`}
                  onClick={() => select(row.id)}>{labels.open}</Button>
              </li>)}</ul>}
    {state.phase === 'ready' && state.nextCursor && <Button variant="secondary"
      onClick={() => { void controller.nextPage(); }}>{labels.nextPage}</Button>}
  </section>;
}
