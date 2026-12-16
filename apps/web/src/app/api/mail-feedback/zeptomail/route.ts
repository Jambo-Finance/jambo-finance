import { handleZeptoMailFeedback } from '@/server/mail-feedback/zeptomail';

export const runtime = 'nodejs';
export const POST = handleZeptoMailFeedback;
