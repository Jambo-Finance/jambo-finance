import "server-only";

import english from "../../message-catalogs/public-meeting-location/en.json";
import swahili from "../../message-catalogs/public-meeting-location/sw.json";
import type { Locale } from "./routing";

const addressLines = ["1730 W Cameron Avenue, Suite 200", "West Covina, CA 91790"] as const;

export function getPublicMeetingLocation(locale: Locale) {
  const { appointmentNote } = locale === "sw" ? swahili : english;
  return { addressLines, appointmentNote };
}

export type PublicMeetingLocation = ReturnType<typeof getPublicMeetingLocation>;
