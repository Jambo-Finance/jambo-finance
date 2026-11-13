import { ClientIntakePage } from '@/features/client-account/intake-page';
import { clientIntakePageMetadata } from '@/features/client-account/page-settings';

export const generateMetadata = clientIntakePageMetadata;

export default function IntakePage() { return <ClientIntakePage />; }
