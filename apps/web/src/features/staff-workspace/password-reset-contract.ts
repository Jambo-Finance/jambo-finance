export type StaffPasswordResetViewer = Readonly<{ userId: string; sessionId: string }>;

export type StaffPasswordResetInput = Readonly<{
  viewer: StaffPasswordResetViewer;
  targetUserId: string;
  expectedRevision: number;
  expectedEmail: string;
  requestId: string;
}>;

export type StaffPasswordResetReceipt = Readonly<{
  viewer: StaffPasswordResetViewer;
  requestId: string;
  targetUserId: string;
  deliveryState: 'submitted' | 'failed' | 'replayed';
}>;
