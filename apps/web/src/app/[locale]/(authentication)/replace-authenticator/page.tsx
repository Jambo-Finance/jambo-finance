import { getAuthenticatorReplacementMetadata, renderAuthenticatorReplacementPage } from '@/features/authentication/authenticator-replacement-page';

type ReplacementPageProps = PageProps<'/[locale]/replace-authenticator'>;

export function generateMetadata({ params }: ReplacementPageProps) {
  return getAuthenticatorReplacementMetadata(params);
}

export default function ReplaceAuthenticatorPage({ params }: ReplacementPageProps) {
  return renderAuthenticatorReplacementPage(params);
}
