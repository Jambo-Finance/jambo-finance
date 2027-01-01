import { closeEngineeringSettingsRequest, handleEngineeringSettingsRequest } from '@/server/engineering-settings/transport';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const POST = handleEngineeringSettingsRequest;
export const GET = closeEngineeringSettingsRequest;
export const HEAD = closeEngineeringSettingsRequest;
export const OPTIONS = closeEngineeringSettingsRequest;
export const PUT = closeEngineeringSettingsRequest;
export const PATCH = closeEngineeringSettingsRequest;
export const DELETE = closeEngineeringSettingsRequest;
