"use client";

import { createContext, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { defaultAuthenticationContinuation } from "@/features/authentication/continuation";
import { hasSignedInBefore, subscribeToSignInHistory } from "@/features/authentication/returning-browser";
import { sessionChangeChannel } from "@/features/staff-session/controller";
import { createAccountSessionHttpPort } from "@/features/staff-session/http-client";
import { Link } from "@/localization/navigation";
import type { Locale } from "@/localization/routing";

export type PublicEntry = "registration" | "returningSignIn" | "dashboard" | "setup" | "signIn";

const PublicEntryContext = createContext<PublicEntry | null>(null);

export function usePublicEntry() {
  return useContext(PublicEntryContext);
}

function PublicEntryReader({ children }: { children: ReactNode }) {
  const [sessionEntry, setSessionEntry] = useState<PublicEntry | null>(null);
  const returningBrowser = useSyncExternalStore(subscribeToSignInHistory, hasSignedInBefore, () => false);
  const entry = sessionEntry ?? (returningBrowser ? "returningSignIn" : "registration");

  useEffect(() => {
    const session = createAccountSessionHttpPort();
    let request: AbortController | undefined;
    function refresh() {
      request?.abort();
      if (document.hidden) return;
      const current = request = new AbortController();
      const signal = AbortSignal.any([current.signal, AbortSignal.timeout(5_000)]);
      void session.status(signal).then(status => {
        if (signal.aborted) return;
        switch (status.state) {
          case "active":
          case "warning": setSessionEntry("dashboard"); break;
          case "setup-required": setSessionEntry("setup"); break;
          case "locked":
          case "reauthentication-required":
          case "recovery-restricted": setSessionEntry("signIn"); break;
          default: setSessionEntry(null);
        }
      }).catch(() => {
        if (!current.signal.aborted) setSessionEntry(null);
      });
    }

    refresh();
    document.addEventListener("visibilitychange", refresh);
    let channel: BroadcastChannel | undefined;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(sessionChangeChannel);
        channel.onmessage = event => { if (event.data === "changed") refresh(); };
      } catch { /* A foreground visit still checks the current session. */ }
    }
    return () => {
      request?.abort();
      channel?.close();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  return <PublicEntryContext value={entry}>{children}</PublicEntryContext>;
}

export function PublicEntryProvider({ children }: { children: ReactNode }) {
  return usePublicEntry() === null ? <PublicEntryReader>{children}</PublicEntryReader> : children;
}

export function DashboardNavigationLink({ locale, children, reserveSpace }: {
  locale: Locale;
  children: ReactNode;
  reserveSpace: boolean;
}) {
  if (usePublicEntry() !== "dashboard") {
    return reserveSpace ? <span className="public-dashboard-slot invisible" aria-hidden="true">{children}</span> : null;
  }

  return <Link href={defaultAuthenticationContinuation} locale={locale} prefetch={false}
    className={reserveSpace ? "public-dashboard-slot" : undefined}>{children}</Link>;
}
