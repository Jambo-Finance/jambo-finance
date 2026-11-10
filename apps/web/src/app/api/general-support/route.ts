import { closeGeneralSupportRequest, handleGeneralSupportRequest } from '@/server/general-support/route-handler';

export const POST = handleGeneralSupportRequest;
export const GET = closeGeneralSupportRequest;
export const HEAD = closeGeneralSupportRequest;
export const OPTIONS = closeGeneralSupportRequest;
export const PUT = closeGeneralSupportRequest;
export const PATCH = closeGeneralSupportRequest;
export const DELETE = closeGeneralSupportRequest;
