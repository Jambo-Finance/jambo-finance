import { validateResourceRequest } from '@/configuration/authentication-access';
import { closeWorkspaceRequest } from '@/server/staff-workspace/transport';
import { isLocalPreparationPilotEnabled } from '@/server/tax-filing-cases/preparation-pilot';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (!isLocalPreparationPilotEnabled() || url.pathname !== '/api/staff-workspace/preparation'
    || url.search || url.hash) return closeWorkspaceRequest();
  const admitted = validateResourceRequest(request);
  if (!admitted) return closeWorkspaceRequest();
  const { createPreparationRequestHandler } = await import('@/server/tax-filing-cases/preparation-handler');
  return createPreparationRequestHandler({ origin: new URL(admitted.url).origin })(admitted);
}

export const GET = closeWorkspaceRequest;
export const HEAD = closeWorkspaceRequest;
export const OPTIONS = closeWorkspaceRequest;
export const PUT = closeWorkspaceRequest;
export const PATCH = closeWorkspaceRequest;
export const DELETE = closeWorkspaceRequest;
