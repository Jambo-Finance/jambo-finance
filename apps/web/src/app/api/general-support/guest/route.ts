import { closeGuestRequest, handleGuestRequest } from '@/server/general-support/guest-route-handler';

export const POST = handleGuestRequest;
export const GET = closeGuestRequest;
export const HEAD = closeGuestRequest;
export const OPTIONS = closeGuestRequest;
export const PUT = closeGuestRequest;
export const PATCH = closeGuestRequest;
export const DELETE = closeGuestRequest;
