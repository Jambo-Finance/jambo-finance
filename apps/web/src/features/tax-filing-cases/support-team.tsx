'use client';

import { Button } from '@/components/controls/button';
import type { SupportTeamPage, ConversationLabels } from './conversation-contracts';

type SupportTeamProps = {
  id: string;
  page: SupportTeamPage;
  labels: ConversationLabels;
  loading: boolean;
  onLoadMore: () => void;
};

export function SupportTeam({ id, page, labels, loading, onLoadMore }: SupportTeamProps) {
  return (
    <section className='filing-workspace-team' aria-labelledby={id} data-testid='support-team' aria-busy={loading}>
      <div className='filing-workspace-section-heading'>
        <h2 id={id}>{labels.team}</h2>
        <p className='filing-workspace-count'>{page.members.length} {labels.countLabel}</p>
      </div>
      {page.members.length ? (
        <div className='filing-workspace-team-scroll' tabIndex={0} role='region' aria-labelledby={id} data-scroll-region='team'>
          <ul className='filing-workspace-people'>
          {page.members.map((member) => (
            <li key={member.userId} data-support-role={member.supportRole}>
              <strong className='filing-workspace-person-name'>{member.fullName ?? labels.missingName}</strong>
              <div className='filing-workspace-person-roles'>
                <span>{member.supportRole === 'primary' ? labels.primary : labels.additional}</span>
                <span>{member.role === 'founder' ? labels.founder : labels.staff}</span>
              </div>
            </li>
          ))}
          </ul>
        </div>
      ) : <p className='filing-workspace-muted'>{labels.noSupport}</p>}
      {page.nextCursor && (
        <Button variant='secondary' disabled={loading} onClick={onLoadMore} data-testid='load-more-team'>
          {loading ? labels.loading : labels.moreTeam}
        </Button>
      )}
    </section>
  );
}
