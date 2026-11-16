"use client";

import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import { PublicEntryProvider, usePublicEntry, type PublicEntry } from "@/components/public/entry-context";
import { defaultAuthenticationContinuation, withAuthenticationContinuation } from "@/features/authentication/continuation";
import { Link } from "@/localization/navigation";

type EntryLabels = Record<PublicEntry, string>;
const EntryLabelsContext = createContext<EntryLabels | null>(null);
const destinations = {
  registration: "/register",
  returningSignIn: "/sign-in",
  dashboard: defaultAuthenticationContinuation,
  setup: withAuthenticationContinuation("/sign-in", defaultAuthenticationContinuation),
  signIn: withAuthenticationContinuation("/sign-in?notice=session-ended", defaultAuthenticationContinuation),
};

export function LandingEntryProvider({ labels, children }: { labels: EntryLabels; children: ReactNode }) {
  return <PublicEntryProvider><EntryLabelsContext value={labels}>{children}</EntryLabelsContext></PublicEntryProvider>;
}

function useLandingEntry() {
  const entry = usePublicEntry();
  const labels = useContext(EntryLabelsContext);
  if (!entry || !labels) throw new Error("Landing actions require LandingEntryProvider.");
  return { entry, labels };
}

export function LandingEntryLink({ children, ...linkProps }: Omit<ComponentProps<typeof Link>, "href" | "prefetch">) {
  const { entry, labels } = useLandingEntry();
  return (
    <Link {...linkProps} href={destinations[entry]} prefetch={false}>
      <span className="jambo-finance-get-started-label">
        {Object.entries(labels).map(([destination, label]) => (
          <span key={destination} aria-hidden={destination === entry ? undefined : true}>{label}</span>
        ))}
      </span>
      {children}
    </Link>
  );
}

export function LandingRegistrationHelper({ className, children }: { className?: string; children: string }) {
  const { entry } = useLandingEntry();
  return <p className={className} aria-hidden={entry === "registration" ? undefined : true}>{children}</p>;
}
