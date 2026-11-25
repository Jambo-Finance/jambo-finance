import { validateResourceRequest } from '@/configuration/authentication-access';
import { closeWorkspaceRequest } from '@/server/staff-workspace/transport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const admitted = validateResourceRequest(request);
  if (!admitted) return closeWorkspaceRequest();
  const { createCaseEmailAdminHandler } = await import('@/server/staff-workspace/case-email');
  return createCaseEmailAdminHandler({ origin: new URL(admitted.url).origin })(admitted);
}

export const GET = closeWorkspaceRequest;
export const HEAD = closeWorkspaceRequest;
export const OPTIONS = closeWorkspaceRequest;
export const PUT = closeWorkspaceRequest;
export const PATCH = closeWorkspaceRequest;
export const DELETE = closeWorkspaceRequest;
