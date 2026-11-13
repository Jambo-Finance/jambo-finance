'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { Button } from "@/components/controls/button";
import { defaultAuthenticationContinuation, withAuthenticationContinuation } from "@/features/authentication/continuation";
import { sessionChangeChannel } from "@/features/staff-session/controller";
import { createAccountSessionHttpPort } from "@/features/staff-session/http-client";
import { Link } from "@/localization/navigation";

type LandingEntry = "registration" | "dashboard" | "setup" | "signIn";
type EntryLabels = Record<LandingEntry, string>;
const EntryContext = createContext<{ entry: LandingEntry; labels: EntryLabels } | null>(null);
const destinations = {
  registration: "/register",
  dashboard: defaultAuthenticationContinuation,
  setup: withAuthenticationContinuation("/sign-in", defaultAuthenticationContinuation),
  signIn: withAuthenticationContinuation("/sign-in?notice=session-ended", defaultAuthenticationContinuation),
};

export function LandingEntryProvider({ labels, children }: { labels: EntryLabels; children: ReactNode }) {
  const [entry, setEntry] = useState<LandingEntry>("registration");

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
          case "warning": setEntry("dashboard"); break;
          case "setup-required": setEntry("setup"); break;
          case "locked":
          case "reauthentication-required":
          case "recovery-restricted": setEntry("signIn"); break;
          default: setEntry("registration");
        }
      }).catch(() => {
        if (!current.signal.aborted) setEntry("registration");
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

  return <EntryContext value={{ entry, labels }}>{children}</EntryContext>;
}

export function GetStartedButton({ registrationHelper, helperClassName }: {
  registrationHelper: string;
  helperClassName?: string;
}) {
  const action = useContext(EntryContext);
  if (!action) throw new Error("Landing actions require LandingEntryProvider.");
  const { entry, labels } = action;
  const registration = entry === "registration";
  return (
    <>
      <div className="jambo-finance-get-started-control">
        <Button asChild variant="primary" className="jambo-finance-get-started-button">
          <Link href={destinations[entry]} prefetch={registration ? undefined : false}>
            <span className="jambo-finance-get-started-label">
              {Object.entries(labels).map(([destination, label]) => (
                <span key={destination} aria-hidden={destination === entry ? undefined : true}>{label}</span>
              ))}
            </span>
            <svg viewBox="0 0 24 24" className="size-5 shrink-0 fill-none stroke-current" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
              <path d="M7 17 17 7M7 7h10v10" />
            </svg>
          </Link>
        </Button>
      </div>
      <p className={helperClassName} aria-hidden={registration ? undefined : true}>{registrationHelper}</p>
    </>
  );
}
