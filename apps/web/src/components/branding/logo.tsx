import type { Locale } from "@/localization/routing";

export function Logo({ locale, homeLabel, appearance = "plain" }: {
  locale: Locale;
  homeLabel: string;
  appearance?: "plain" | "shadow";
}) {
  return (
    <a
      href={`/${locale}`}
      aria-label={homeLabel}
      data-jambo-finance-logo=""
      className="brand inline-flex min-h-11 min-w-11 items-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring"
    >
      {/* The embedding color-scheme selects an intact official variant; the photo header uses white. */}
      {/* eslint-disable-next-line @next/next/no-img-element -- A tiny adaptive SVG needs no raster optimizer. */}
      <img
        src="/brand/jambo-finance-logo.svg"
        alt=""
        width={43}
        height={48}
        fetchPriority="low"
        className={[
          "h-12 w-auto shrink-0",
          appearance === "shadow"
            ? "drop-shadow-[0_1px_1px_rgba(34,15,49,0.65)]"
            : "",
        ].join(" ")}
      />
      <span className="font-sans text-xl leading-tight font-bold">
        Jambo Finance
      </span>
    </a>
  );
}
