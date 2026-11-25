'use client';

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { Locale } from '@/localization/routing';
import type { AccountSettingsLabels } from '../account-settings/sections';
import type { AuthenticationMessages } from '../authentication/messages';
import { createDashboardClient } from '../client-dashboard/dashboard-client';
import { createClientAccountController, type ClientAccountController } from './controller';
import { createIntakeClient, type IntakeClient } from './intake-client';
import type { ClientAccountLabels, IntakeLabels } from './labels';

type AccountContext = {
  controller: ClientAccountController;
  origin: string;
  locale: Locale;
  labels: ClientAccountLabels;
  settingsLabels: AccountSettingsLabels;
  intakeLabels: IntakeLabels;
  authenticationMessages: AuthenticationMessages;
  navigationLabels: { home: string; language: string; toNight: string; toDay: string };
};
const Context = createContext<AccountContext | null>(null);

export function ClientAccountProvider({ children, intake, ...options }: Omit<AccountContext, 'controller'> & {
  children: ReactNode;
  intake?: IntakeClient;
}) {
  const [controller] = useState(() => createClientAccountController({ origin: options.origin, dashboard: createDashboardClient(),
    intake: intake ?? createIntakeClient('/api/account/intake', { allowGuidedAnswers: true }) }));
  useEffect(() => () => {
    // Conceal rather than permanently disposing a retained Strict Mode instance.
    // Browser listeners belong to the session panel and are removed by it.
    controller.conceal(); controller.session.conceal();
  }, [controller]);
  return <Context value={{ ...options, controller }}>{children}</Context>;
}

export function useClientAccount() {
  const value = useContext(Context);
  if (!value) throw new Error('Client account content requires its provider.');
  const state = useSyncExternalStore(value.controller.subscribe, value.controller.getSnapshot, value.controller.getServerSnapshot);
  return { ...value, state };
}
