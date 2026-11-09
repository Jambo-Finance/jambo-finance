"use client";

import dynamic from "next/dynamic";
import { Suspense } from "react";
import type { Locale } from "@/localization/routing";
import { getErrorMessages } from "./error-messages";

const PublicErrorPage = dynamic(() =>
  import("./public-error-page").then(module => module.PublicErrorPage)
);

export function NotFoundContent({ locale }: { locale: Locale }) {
  const { NotFound, Actions } = getErrorMessages(locale);
  return (
    <Suspense fallback={
      <main className="mx-auto w-full max-w-2xl px-6 py-12 text-foreground">
        <h1 className="text-3xl leading-tight font-medium tracking-tight">{NotFound.heading}</h1>
        <p className="mt-5 text-lg leading-relaxed">{NotFound.description}</p>
        <a href={`/${locale}`} className="mt-6 inline-flex min-h-11 items-center text-lg underline underline-offset-4 focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-ring">
          {Actions.home}
        </a>
      </main>
    }>
      <PublicErrorPage locale={locale} kind="not-found" />
    </Suspense>
  );
}
