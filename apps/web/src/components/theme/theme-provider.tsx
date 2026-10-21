'use client';

import type { ReactNode } from 'react';
import { ThemeProvider as NextThemeProvider } from 'next-themes';
import {
  defaultTheme,
  themeStorageKey,
} from '@/components/theme/theme-settings';

type ThemeProviderProps = {
  children: ReactNode;
};

export function ThemeProvider({
  children,
}: ThemeProviderProps) {
  return (
    <NextThemeProvider
      attribute='data-theme'
      defaultTheme={defaultTheme}
      enableSystem={false}
      themes={['light', 'dark']}
      storageKey={themeStorageKey}
    >
      {children}
    </NextThemeProvider>
  );
}
