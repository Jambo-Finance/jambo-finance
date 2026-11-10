import { closeWorkspaceRequest, handleWorkspaceSessionRequest } from '@/server/staff-workspace/transport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const POST = handleWorkspaceSessionRequest;
export const GET = closeWorkspaceRequest;
export const HEAD = closeWorkspaceRequest;
export const OPTIONS = closeWorkspaceRequest;
export const PUT = closeWorkspaceRequest;
export const PATCH = closeWorkspaceRequest;
export const DELETE = closeWorkspaceRequest;
