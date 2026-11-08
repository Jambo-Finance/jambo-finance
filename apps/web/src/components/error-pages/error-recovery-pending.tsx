import type { Locale } from "@/localization/routing";
import { getErrorMessages } from "./error-messages";

// Keep real recovery actions available while React loads the decorated body.
export function ErrorRecoveryPending({ locale, retry }: { locale: Locale; retry: () => void }) {
  const { Unexpected, Actions } = getErrorMessages(locale);
  return (
    <main className="mx-auto w-full max-w-2xl px-6 py-12 text-foreground" role="alert">
      <h1 className="text-3xl leading-tight font-medium tracking-tight">{Unexpected.heading}</h1>
      <p className="mt-5 text-lg leading-relaxed">{Unexpected.description}</p>
      <div className="mt-6 flex flex-wrap items-center gap-6">
        <button type="button" onClick={retry} className="min-h-[58px] rounded-lg bg-primary px-5 py-3 text-xl font-semibold text-primary-foreground focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-ring">
          {Actions.retry}
        </button>
        <a href={`/${locale}`} className="inline-flex min-h-11 items-center text-lg underline underline-offset-4 focus-visible:outline-3 focus-visible:outline-offset-4 focus-visible:outline-ring">{Actions.home}</a>
      </div>
    </main>
  );
}
