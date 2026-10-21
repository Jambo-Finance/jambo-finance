# Jambo Finance web

The `@jambo-finance/web` Next.js workspace implements the bilingual public homepage.
English (`/en`) and Tanzanian Swahili (`/sw`) use server-rendered catalogs, with
seamless next-intl navigation and a remembered language choice. The homepage is
an alpha candidate; registration, protected accounts and tax operations are not
implemented. The owner has not declared the homepage complete.

Run from the repository root:

```sh
pnpm --filter @jambo-finance/web dev
pnpm --filter @jambo-finance/web lint
pnpm --filter @jambo-finance/web typecheck
pnpm --filter @jambo-finance/web build
pnpm --filter @jambo-finance/web start
```

Build uses Turbopack. To test the production build on another device on the same
network, start it with `--hostname 0.0.0.0 --port 3001`, then use this computer's
current LAN address. Development overhead is not production performance evidence.

## Ownership and rendering

```text
src/app/[locale]/
  layout.tsx                 locale document, metadata and local fonts
  (public)/page.tsx           homepage composition and translated wording
  (public)/_components/
    header.tsx, footer.tsx   homepage navigation and branding composition
    get-started-button.*     repeated homepage action
    hero/                    opening layout, savanna and bronze greeting
    journey/                 four Sage steps and finite detail reveals
    continuation/            information, support image and visible FAQ
src/components/
  branding/                  intact official logo and theme-following favicons
  navigation/                shared native language selector
  theme/                     standard next-themes provider and theme switch
  controls/                  application Button wrapper
  ui/                        unchanged upstream shadcn source
src/features/authentication/ prepared layout/header/background/slideshow UI
src/localization/            locale routing, catalog loading and navigation
src/app/globals.css          tokens, Tailwind and ordered feature CSS imports
```

Outfit supplies UI, separate brand text and primary actions; Finger Paint400 is
reserved for the bronze greeting. Both use `next/font/local`. The transparent
header overlays the photograph; its intact white official symbol has a small
drop-shadow, and individual navigation controls provide local contrast. The
footer logo and browser favicons follow the selected site theme. One React component owns
the three favicon links; Apple metadata stays static. The standard next-themes
startup script applies saved theme state. No custom document bootstrap, compressed
asset adapter or runtime Three.js is used.

Ordinary page content is rendered on the server. Small client components own
language/theme controls, illustrative choices, greeting and journey detail motion.
The four journey sections follow natural vertical flow on every screen; the former
horizontal track and sticky stage are retired. The household explanation stays
visible before the Journey H3, whose four steps use H4 headings with left-aligned
paragraphs directly below. Five FAQ articles keep every answer visible beneath
their H2 section heading. Each question is an H3. The articles use a two-column
grid, one column on phones, with the fifth article filling the last row. A small CSS
hover transform applies only to fine-pointer users without reduced motion; the
articles have no click handlers or button semantics.

The journey controller uses viewport intersection, bounded scroll measurements
and the Web Animations API. Only small secondary objects fade in when the stable
illustration center crosses the viewport midpoint. People remain fixed. Motion
replays after exit/re-entry, has no visible Replay control or continuous loop, and
settles on cancellation/failure. Late-ready artwork already in view remains a
complete still instead of being erased to prepare an animation.

The journey stills use Next's documented `getImageProps` to create optimizer URLs
for their prepared 480/640/880/1280px candidates. The owner-approved qualities are
Register95, Verify90, Situation100 and Documents95. `picture`, `srcSet` and accurate
`sizes` select the encoded AVIF; original responsive WebP is the recovery path.
The fallback `Image` uses `unoptimized`; the first AVIF source still uses Next
encoding. Small SVG image tiles retain their approved originals for native motion.
Stable dimensions/aspect ratio reserve the full scene before loading.

Hero, support and bronze images retain their reviewed prepared AVIF/WebP delivery:
the tested re-encodings did not establish a smaller, detail-preserving replacement.
Both hero-theme pictures have real initial-HTML sources, explicit dimensions,
native lazy eligibility and high fetch priority. Standard next-themes startup
selects `data-theme`; CSS hides the opposite picture. Measured Chrome requests
only the selected source, which is not a universal engine/no-JavaScript guarantee.
Browser caching/revalidation and first-visit loading are separate. Small transparent
artwork tiles supply the optional detail animation; the complete still is the
server-rendered/no-JavaScript/error fallback.

The approved delivery copies are resized/lossy, not pixel-identical masters.
Originals, settings, source hashes and visual comparisons remain in the local
reference pack. Source and license notices ship under `public/licenses/`.
Offline processing runs in a separate disposable tooling workspace. Next's normal
optional Sharp dependency is retained with its scaffold installation script denied;
Next owns the normal image optimizer and cache. No standalone Sharp processing
runs in this repository. No Docker or new animation library was added for this pass.

The shared Button wrapper owns application styling and native/link contracts while
[upstream shadcn source and its license](public/licenses/shadcn-ui-license.txt)
remain unchanged. CSS/data/storage compatibility strings intentionally remain stable.

## Verification and remaining scope

The precise current source/canvas identities, responsive/motion/fallback results,
performance and limits belong in the local development handoff Section0.4 and its linked receipts;
this README does not duplicate mutable score histories. The97+ measured-profile
and99+ broader Lighthouse targets are not established by a build or planned check.
Local Lighthouse is not field Core Web Vitals or public PageSpeed evidence.

Registration actions remain `aria-disabled` with pending-destination metadata;
“How it works” reaches `#welcome-begin`. Footer About/Privacy/Terms remain pending.
Catalog review status distinguishes reviewed public copy from expanded study copy;
the new Swahili headings “Hatua za kuanza” and “Maswali yako” await native review.
The [hero provenance](public/licenses/jambo-finance-hero-asset-provenance.txt)
preserves historical source-photo rights limits separately from local staging.
GitHub, initial CI and VPS delivery await owner-deemed homepage completion.

The root `docs/` reference pack is local and excluded from application builds.
It contains surviving masters, design studies, the learning tutorial and verification
receipts. The exact former restoration ZIP is missing; the recovery record in the
handoff documents that limitation. A fresh clone needs the local pack supplied separately;
application imports and build commands must remain independent of it.
