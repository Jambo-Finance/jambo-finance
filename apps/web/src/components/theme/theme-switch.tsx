"use client";

import { useEffect, useState, type ComponentProps } from "react";
import { useTheme } from "next-themes";

type ThemeSwitchProps = {
  labels: {
    toNight: string;
    toDay: string;
  };
} & Omit<ComponentProps<"button">, "onClick" | "aria-label" | "title">;

export function ThemeSwitch({
  labels,
  ...buttonProps
}: ThemeSwitchProps) {
  const { resolvedTheme, setTheme } = useTheme();
  const [isMounted, setIsMounted] =
    useState(false);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- next-themes documents a mount guard so saved-theme controls hydrate safely.
    setIsMounted(true);
  }, []);

  // The server cannot know a saved browser choice; reserve the canvas target.
  if (!isMounted) {
    return <span aria-hidden="true" className="inline-block size-11 shrink-0" />;
  }

  const isDarkTheme = resolvedTheme === "dark";
  const actionLabel = isDarkTheme
    ? labels.toDay
    : labels.toNight;

  return (
    <button
      {...buttonProps}
      type="button"
      aria-label={actionLabel}
      title={actionLabel}
      onClick={() => setTheme(isDarkTheme ? "light" : "dark")}
    >
      <svg
        className="size-4.75 fill-none stroke-current"
        viewBox="0 0 24 24"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
      >
        {isDarkTheme ? (
          <>
            <circle cx="12" cy="12" r="3.5" />
            <path d="M12 2v2M12 20v2M4.93 4.93l1.42 1.42M17.65 17.65l1.42 1.42M2 12h2M20 12h2M4.93 19.07l1.42-1.42M17.65 6.35l1.42-1.42" />
          </>
        ) : (
          <path d="M20 15.2A8.2 8.2 0 0 1 8.8 4 8.2 8.2 0 1 0 20 15.2Z" />
        )}
      </svg>
    </button>
  );
}
