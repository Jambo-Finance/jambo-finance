"use client";

import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { favicons } from "./favicons";

export function FaviconTheme() {
  const { resolvedTheme } = useTheme();
  const [mounted, setMounted] = useState(false);
  const appearance = mounted && resolvedTheme === "dark" ? "dark" : "light";

  // Match the server's light icons during hydration; React owns later href updates.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- A one-time next-themes mount guard preserves the selected light SSR favicon behavior.
    setMounted(true);
  }, []);

  return (
    <>
      {favicons.map((favicon) => (
        <link
          key={favicon.type}
          rel="icon"
          type={favicon.type}
          sizes={favicon.sizes}
          href={favicon[appearance]}
        />
      ))}
    </>
  );
}
