import { handleIntakeDocuments } from '@/server/tax-filing-cases/intake-documents-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export { handleIntakeDocuments as GET, handleIntakeDocuments as POST };
