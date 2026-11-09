import { closeStaffSessionRequest, handleStaffSessionRequest } from '@/server/staff-session/route-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export { handleStaffSessionRequest as POST };
export {
  closeStaffSessionRequest as GET,
  closeStaffSessionRequest as HEAD,
  closeStaffSessionRequest as OPTIONS,
  closeStaffSessionRequest as PUT,
  closeStaffSessionRequest as PATCH,
  closeStaffSessionRequest as DELETE,
};
