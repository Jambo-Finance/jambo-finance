import { closeMailWakeRequest, handleMailWakeRequest } from '@/server/mail-worker/wake-relay';

export const runtime = 'nodejs';
export const POST = handleMailWakeRequest;
export const GET = closeMailWakeRequest;
export const HEAD = closeMailWakeRequest;
export const OPTIONS = closeMailWakeRequest;
export const PUT = closeMailWakeRequest;
export const PATCH = closeMailWakeRequest;
export const DELETE = closeMailWakeRequest;
