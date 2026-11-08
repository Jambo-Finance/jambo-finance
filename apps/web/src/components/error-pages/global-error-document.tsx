/* eslint-disable @next/next/no-html-link-for-pages -- Root recovery reloads the document independently of the failed router/provider tree. */
import { Logo } from "@/components/branding/logo";
import type { Ref } from "react";
import { getErrorMessages } from "./error-messages";

// Inline essential styles survive replacement of the failed root layout and CSS tree.
const essentialStyles = `
html{color-scheme:light;background:#f8f5fc;color:#2e1a47;font-family:Arial,sans-serif}
body{margin:0}.global-error-document{box-sizing:border-box;max-width:74rem;margin:auto;padding:1.75rem clamp(1.25rem,5vw,3rem);min-height:100svh}
.global-error-document *{box-sizing:border-box}.global-error-document a{color:inherit}.global-error-document .brand{display:inline-flex;align-items:center;gap:.75rem;min-height:44px;text-decoration:none}
.global-error-document .brand img{width:38px;height:43px;color-scheme:light}.global-error-document .brand span{font-size:1.4375rem;font-weight:700}
.global-error-document main{max-width:44rem;margin:4rem auto}.global-error-document h1{font-size:2.25rem;line-height:1.15;font-weight:500;letter-spacing:-.025em;margin:0}
.global-error-document h2{font-size:1.875rem;line-height:1.2;font-weight:500;letter-spacing:-.02em;margin:2.5rem 0 0}.global-error-document p{font-size:1.0625rem;line-height:1.55;margin:.875rem 0 0}
.global-error-document button{display:inline-flex;flex-wrap:wrap;align-items:center;justify-content:center;gap:.5rem;max-width:100%;min-height:58px;margin-top:1.75rem;padding:.875rem 1.125rem;border:0;border-radius:9px;background:#4b0082;color:#fff;font:600 1.125rem/1.3 Arial,sans-serif;cursor:pointer}
.global-error-document nav{display:flex;flex-wrap:wrap;gap:.5rem 1.5rem;margin-top:1.375rem}.global-error-document nav a{display:inline-flex;align-items:center;min-height:44px;text-underline-offset:5px}
.global-error-document :focus-visible{outline:3px solid #4b0082;outline-offset:4px}.global-error-document footer{font-size:.875rem;margin-top:2.625rem}
@media(max-width:650px){.global-error-document main{margin-top:2.8125rem}.global-error-document h1{font-size:1.875rem}.global-error-document h2{font-size:1.6875rem}}
`;

export function GlobalErrorDocument({ retry, headingRef }: { retry: () => void; headingRef?: Ref<HTMLHeadingElement> }) {
  const english = getErrorMessages("en");
  const swahili = getErrorMessages("sw");
  return (
    <html lang="en">
      <body>
        <title>{`Jambo Finance | ${english.Global.documentTitle} / ${swahili.Global.documentTitle}`}</title>
        <meta name="description" content={`${english.Global.metadataDescription} / ${swahili.Global.metadataDescription}`} />
        <meta name="robots" content="noindex, nofollow" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <style>{essentialStyles}</style>
        <div className="global-error-document">
          <header><Logo locale="en" homeLabel={english.Global.home} /></header>
          <main>
            <div lang="en"><h1 ref={headingRef} tabIndex={-1}>{english.Unexpected.heading}</h1><p>{english.Unexpected.description}</p></div>
            <div lang="sw-TZ"><h2>{swahili.Unexpected.heading}</h2><p>{swahili.Unexpected.description}</p></div>
            <button type="button" onClick={retry}>
              <span lang="en">{english.Actions.retry}</span><span aria-hidden="true">/</span><span lang="sw-TZ">{swahili.Actions.retry}</span>
            </button>
            <nav aria-label="Jambo Finance">
              <a href="/en" lang="en">{english.Global.home}</a>
              <a href="/sw" lang="sw-TZ">{swahili.Global.home}</a>
            </nav>
          </main>
          <footer>Jambo Finance</footer>
        </div>
      </body>
    </html>
  );
}
