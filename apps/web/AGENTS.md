<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

## Workspace ownership

Read the root AGENTS.md and live execution board before work. `src/app` owns Next
route entries; `src/features` owns reusable interactions; `src/components` owns
shared controls/composition; `src/server` owns server-only services and adapters;
`src/database` owns schema. Keep public contracts independent of runtime secrets.
Use the existing lint/type/test commands and preserve behavior during naming work.
The owner separately selected standalone Vale and its integration with the existing
project language skill; use its scoped wording checks and source review. Keep
historical implementation notes in dated evidence rather than current instructions.
