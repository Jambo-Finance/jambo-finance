/** Private case-scoped status only. Account verification is not this decision. */
export type IdentityReviewState = 'not-submitted' | 'pending' | 'corrections-requested' | 'approved';

export type IdentityStatusResult = Readonly<{
  viewerUserId: string;
  taxFilingCaseId: string;
  taxYear: number;
  subjectId: string | null;
  inputRevision: number;
  state: IdentityReviewState;
  submission: Readonly<{
    id: string;
    revision: number;
    submittedAt: string;
    correctionReason: string | null;
  }> | null;
  collectionEnabled: boolean;
  taxDocumentUploadEnabled: boolean;
}>;

export type IdentityErrorCode = 'UNAUTHORIZED' | 'FORBIDDEN' | 'INVALID_REQUEST'
  | 'IDENTITY_CHANGED' | 'IDENTITY_COLLECTION_UNAVAILABLE' | 'IDENTITY_UNAVAILABLE'
  | 'PRACTICE_AUTHORIZATION_CHANGED' | 'PRACTICE_AUTHORIZATION_UNAVAILABLE' | 'REQUEST_KEY_REUSED';

export type IdentityClient = {
  read(taxFilingCaseId: string, signal: AbortSignal): Promise<IdentityStatusResult>;
};
