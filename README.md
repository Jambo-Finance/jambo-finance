# Jambo Finance

[![CI](https://github.com/Jambo-Finance/jambo-finance/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Jambo-Finance/jambo-finance/actions/workflows/ci.yml)

Jambo Finance includes an English and Tanzanian Swahili public website, a client
portal for tax filing and support, and a Staff Workspace for case review
and preparation.

## Getting started

Use the Node version in [.node-version](.node-version) and the pnpm version in
[package.json](package.json). From the repository root, install dependencies
and build the packages that Web imports.

```sh
pnpm install --frozen-lockfile
pnpm --filter @jambo-finance/mail build
pnpm --filter @jambo-finance/case-mailbox build
pnpm --filter @jambo-finance/worker build
pnpm --filter @jambo-finance/web dev
```

Supply the approved development settings for protected application flows.
The [Web settings template](infrastructure/web.env.example) shows the setting
names. Open `http://localhost:3000/en` or `http://localhost:3000/sw`.

## Workspace

| Workspace | Purpose |
| --- | --- |
| [Web](apps/web/README.md) | Public pages, Client Account and Staff Workspace |
| [Worker](apps/worker/README.md) | Background mail and document processing |
| [Mail](packages/mail/README.md) | Templates, transport and delivery queue |
| [Case mailbox](packages/case-mailbox/package.json) | Case mailbox and original email handling |
| [CI and deployment](scripts/ci/README.md) | Validation, release workflows and operator controls |

Run `pnpm test` for the default page checks or `pnpm test --menu` to choose a
named section. The [browser](apps/web/tests/browser/README.md) and
[database](apps/web/tests/database/README.md) guides list fixture prerequisites.
