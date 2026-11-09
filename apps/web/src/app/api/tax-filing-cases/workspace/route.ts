import { closeCaseRequest, handleCaseRequest } from '@/server/tax-filing-cases/route-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export { handleCaseRequest as POST };
export { closeCaseRequest as GET, closeCaseRequest as HEAD, closeCaseRequest as OPTIONS,
  closeCaseRequest as PUT, closeCaseRequest as PATCH, closeCaseRequest as DELETE };
