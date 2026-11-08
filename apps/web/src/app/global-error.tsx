"use client";

import { GlobalErrorDocument } from "@/components/error-pages/global-error-document";
import { useEffect, useRef } from "react";

export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  useEffect(() => { headingRef.current?.focus(); }, [error]);
  return <GlobalErrorDocument retry={retry} headingRef={headingRef} />;
}
