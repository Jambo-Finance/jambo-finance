import type { GuidedIncomeAnswers, GuidedJointAnswers } from './intake-contracts';

export type SpouseIntakeViewer = Readonly<{ userId: string; sessionId: string }>;

export type SpouseInvitationStatus = Readonly<{
  viewer: SpouseIntakeViewer;
} & ({ state: 'eligible' | 'unavailable' } | { state: 'accepted'; href: string })>;

export type SpouseInvitationAcceptance = Readonly<{
  viewer: SpouseIntakeViewer;
  taxFilingCaseId: string;
  spousePersonId: string;
  invitationId: string;
  href: string;
  replayed: boolean;
}>;

export type SpouseInvitationIssue = Readonly<{
  viewer: SpouseIntakeViewer;
  taxFilingCaseId: string;
  spousePersonId: string;
  requestId: string;
  invitationId: string;
  expiresAt: string;
} & ({ replayed: false; token: string } | { replayed: true })>;

export type SpouseInvitationIssuedStatus = Readonly<{
  viewer: SpouseIntakeViewer;
  taxFilingCaseId: string;
  invitation: Readonly<{ invitationId: string; state: 'pending' | 'accepted' | 'expired'; expiresAt: string }> | null;
}>;

export type SpouseIntakeSection = Readonly<{
  viewer: SpouseIntakeViewer;
  taxFilingCaseId: string;
  spousePersonId: string;
  invitationId: string;
  revision: number;
  updatedAt: string;
  spouseIncome: GuidedIncomeAnswers;
  uploadChoice?: GuidedJointAnswers['uploadChoice'];
}>;
