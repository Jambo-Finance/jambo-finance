# General support interfaces

G1b adds staff ticket handling and signed-in customer requests inside the existing
Staff Workspace and Account providers. It creates no shell or sign-in flow.
G1c adds the separate public guest route and brief requester notifications;
visitor text never claims inbox delivery.

## Follow a screen action

The small route entries render `pages.tsx` inside the existing Staff Workspace or
Account provider. `boundary.ts` subscribes to that parent's current identity,
session and capability state. It aborts and conceals module requests synchronously
on access/identity loss or tab hiding; return requires fresh parent admission.
The module loads only when its route is visited.

`http-client.ts` calls the same-origin `/api/general-support` endpoint with bounded
JSON and validates the result shape. `controller.ts` compares both returned viewer
IDs with the current parent binding before retaining data. A pending mutation keeps
one immutable body, request UUID, ticket and revisions for explicit exact retries.
Late work cannot update or navigate another account. A confirmed write followed by
a failed refresh stays confirmed and requires a fresh read before another write.

Replies retain the already loaded history and their acknowledged message while
loading the next bounded page. Visible sequence gaps retain a load-more control;
they never imply complete history. The page restores focus to the composer or
heading only while the original identity/admission is current, and focuses exact
Retry for uncertain writes. Nothing is persisted in browser draft storage.

## Copy and design brief, before authoring

Readers are verified account requesters, approved general-support Staff and current
Workspace Admins. Customers create a request, read/reply to their own history and
explicitly reopen it. Approved Staff/Admins share the inbox, reply and assign work;
only the current assignee or an Admin resolves it. Admins separately manage ordinary
Staff support eligibility. An account issue does not confer account recovery,
tax filing case, document, preparation or signing powers. COM-001/003 and the
current execution board establish these actors/actions. A reply is not resolution.
Uncertain writes offer an exact retry; refreshing starts a new reviewed action.
English and Tanzanian Swahili are drafted together. New Swahili is not native or
qualified approval. No legal, notification-delivery, response-time or live-chat
claim is authored. Names come from current authorized DTOs; examples are never
inserted into product lists.

Actually read before authoring: `.agents/skills/jambo-language-review/SKILL.md`,
its `references/{workflow.md,rubric.md,glossary.json,reference-pack.json}`;
`docs/skills/taste/PROJECT.md` and its complete fourteen-skill catalog;
`docs/skills/taste/skills/{gpt-tasteskill,minimalist-skill,soft-skill,redesign-skill,output-skill}/SKILL.md`;
and `docs/design/PROTOTYPE_CANVAS.md`. Existing Staff Workspace, case conversation,
Account and shared Button/TextField source supplies the implementation references.

Concrete Taste use: restrained reading hierarchy, full readable identity/role
labels, explicit loading/empty/error/uncertain states, quiet borders and responsive
list/thread forms. Existing Outfit, plum/ivory tokens and shared controls override
upstream font, palette, icon and radius defaults. Marketing AIDA, randomized heroes,
imagery quotas, cinematic spacing, GSAP, decorative overlays and new icon/font
dependencies do not fit this operational surface. No simulated random execution,
canvas authoring or artwork changes occurred. The public-page, raster image,
brandkit, Stitch, brutalist, experimental and legacy alternatives are excluded.

Contextual language review read the Swahili independently, then checked the pair
for requester versus staff/Admin authority, status versus reply, exact retry and
uncertain outcomes, and absence of delivery/recovery promises. The current shared
`Mfanyakazi`/`Msimamizi` role vocabulary and localized Workspace name are reused.
Access states describe whether the listed person has permission, rather than
claiming worker qualification. Assignment names identify retained responsibility;
the picker uses current eligible roles and messages retain the role when sent.
The glossary's two bounded public-page entries do not approve this new copy.
This agent found no additional meaning/role issue in the final bounded copy;
Swahili naturalness and secure-interface qualified/native review remain pending.
No legal conclusion or artwork/OG review was needed; there is no new image text.

The root's source-bound offline receipt records53 unique passing tests:27 shared
Workspace/continuation, five client,15 controller/boundary and six actual API
transport checks. The scoped noEmit/nonincremental type closure and application
lint pass. Final installed Vale3.26.0 checked64 English segments with zero findings
or skips. These checks include the final copy; they do not establish native
Swahili, legal or rendered accessibility acceptance. The separate PostgreSQL18.6
receipt records54 passing schema/service/race/populated-migration tests, including
parents, with disposable fixture cleanup. Browser evidence covers48 normal contexts
across en/sw, light/dark and320/768/1440 widths, plus seven passing interaction
scenarios. The normal-state results precede the final focus-only fix and are
retained through an explicit source bridge; the seven final flows were rerun.
They use actual module/parent components with synthetic HTTP DTOs, not native Auth
or a retained database. The normal Next16.4.5 Turbopack production build and its
TypeScript phase pass over committed45dc166 plus the49 frozen G1b files, with no
configuration transform or private environment. The isolated copy contains no docs
and uses cloned installed dependencies without an install. Owned build, browser
and PostgreSQL resources are removed; source and dependency drift checks are clean.
The local G1b receipt in `docs/output/general-support-foundation-2026-11-08/`
records exact hashes, logs, limitations and the schema-before-release dependency.
Source completion is separate from schema/grant activation and publication.


## G1c guest screens

The public `/[locale]/support` entry verifies contact before collecting ticket
content. `/[locale]/support/[ticketId]` reopens only that guest ticket after proof.
`guest-controller.ts` owns a separate ticket capability binding, never a native
Auth viewer. Hiding the tab conceals content and aborts reads; return requires
server status before revealing it. An absolute local deadline conceals expired
proof. Cross-tab messages carry only a generic change signal and require a fresh
status check, without sharing codes or content.

An uncertain write retains its exact immutable command for explicit retry. A
confirmed write whose refresh fails remains confirmed. Loaded history and known
acknowledgements stay visible with an explicit gap/load-more state. No drafts or
proof secrets are saved to browser storage. The sign-in page contains a fixed
locale-aware support link; the entry accepts no redirect, token or Auth state.

The new guest and entry catalogs use the existing language/Taste workflow and
operational visual system; source read receipts and contextual EN/SW review are in
`docs/output/general-support-foundation-2026-11-08/g1c-guest-ui.*`. The G1c final
receipt records actual browser contexts/flows, screenshots, language checks and
source hashes. Browser HTTP uses synthetic DTOs. Native Auth, retained data,
qualified language, screen-reader, physical-device and deployed acceptance remain
separate. Public routes require the reviewed schema/rights and private runtime
configuration before publication.
