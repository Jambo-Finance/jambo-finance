import type { listTaxFilingCases } from '../../server/tax-filing-cases/case-lists';

type Page = Awaited<ReturnType<typeof listTaxFilingCases>>;
export type ConversationListRow = Extract<Page['taxFilingCases'][number], { primarySupport: unknown }>;
export type ConversationListCursor = NonNullable<Page['nextCursor']>;
export type ConversationListScope = 'staff' | 'manager';
export type ConversationListResponse = { viewerUserId: string; scope: ConversationListScope;
  taxFilingCases: ConversationListRow[]; nextCursor: ConversationListCursor | null };
export interface ConversationListOperations {
  list(input: { scope: ConversationListScope; cursor?: ConversationListCursor },
    signal: AbortSignal): Promise<ConversationListResponse>;
}
export type ConversationListState = {
  phase: 'idle' | 'loading' | 'ready' | 'concealed' | 'error' | 'unavailable';
  scope: ConversationListScope; viewerUserId: string | null; rows: ConversationListRow[];
  nextCursor: ConversationListCursor | null;
  notice: 'loadFailed' | 'accessLost' | 'sessionExpired' | 'changed' | null;
};
export type ConversationListLabels = {
  title: string; assignedTitle: string; description: string; loading: string; empty: string;
  refresh: string; nextPage: string; open: string; caseReference: string; taxYear: string;
  status: string; primarySupport: string; noPrimarySupport: string; missingName: string;
  founder: string; staff: string; concealed: string;
  notices: Record<NonNullable<ConversationListState['notice']>, string>;
};
