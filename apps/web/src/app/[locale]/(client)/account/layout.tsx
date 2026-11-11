import type { ReactNode } from 'react';
import type { Metadata } from 'next';
import { clientAccountPageSettings } from '@/features/client-account/page-settings';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { labels } = await clientAccountPageSettings(params);
  return { ...labels.Metadata, robots: { index: false, follow: false } };
}

export default function AccountLayout({ children }: { children: ReactNode }) {
  return children;
}
