import { closeStaffSessionRequest, handleStaffSessionRequest } from '@/server/staff-session/route-handler';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export { handleStaffSessionRequest as GET };
export {
  closeStaffSessionRequest as POST,
  closeStaffSessionRequest as HEAD,
  closeStaffSessionRequest as OPTIONS,
  closeStaffSessionRequest as PUT,
  closeStaffSessionRequest as PATCH,
  closeStaffSessionRequest as DELETE,
};
