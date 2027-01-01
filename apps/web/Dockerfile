ARG NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

FROM ${NODE_IMAGE} AS pnpm
RUN --mount=type=bind,source=apps/web/scripts,target=/pnpm-input sh /pnpm-input/install-linux-pnpm.sh

# Share current system certificates between build and production.
FROM ${NODE_IMAGE} AS base

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libatomic1 \
    && rm -rf /var/lib/apt/lists/*

# Install dependencies and compile the application.
FROM base AS build

WORKDIR /app

ENV PNPM_HOME=/pnpm
ENV PATH="/opt/pnpm:/pnpm/bin:$PATH"
ENV NEXT_TELEMETRY_DISABLED=1

COPY --from=pnpm /opt/pnpm /opt/pnpm

RUN test "$(node --version)" = "v24.22.1" \
    && test "$(pnpm --version)" = "12.18.0"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY packages/mail/package.json ./packages/mail/
COPY packages/case-mailbox/package.json ./packages/case-mailbox/

RUN pnpm install --frozen-lockfile --no-runtime

COPY apps/worker/ ./apps/worker/
COPY packages/mail/ ./packages/mail/
COPY packages/case-mailbox/ ./packages/case-mailbox/

# The Web type check includes the document worker entry point.
RUN pnpm --filter @jambo-finance/worker... build
COPY apps/web/ ./apps/web/
RUN pnpm --filter @jambo-finance/web build

# Run only the finished application.
FROM base AS runtime

WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

COPY --from=build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/web/public ./apps/web/public
COPY --from=build --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
COPY --chown=node:node apps/web/scripts/check-runtime.mjs apps/web/scripts/customer-release-target.mjs ./apps/web/
COPY --chown=node:node apps/web/scripts/neon-runtime-profile.mjs apps/web/scripts/general-support-mail-permissions.mjs ./apps/web/
COPY --chown=node:node apps/web/src/configuration/reviewed-return-deployment.ts apps/web/src/configuration/intake-document-deployment.ts ./apps/web/src/configuration/
COPY --chown=node:node apps/web/src/server/tax-filing-cases/preparation-quote-model.ts ./apps/web/src/server/tax-filing-cases/
COPY --chown=node:node apps/web/src/features/client-account/residence-states.ts ./apps/web/src/features/client-account/
COPY --chown=node:node infrastructure/check-mail-worker.mjs infrastructure/engineering-health.mjs ./
RUN test -x /usr/bin/timeout && test -x /usr/bin/sha256sum && node --check /app/engineering-health.mjs
COPY --from=build --chown=node:node /app/packages/mail/dist/wake.js /app/packages/mail/dist/config.js /app/packages/mail/package.json ./mail-wake/

RUN install -d -m 0700 -o node -g node /run/jambo-finance-case-notice \
    /run/jambo-finance-document /var/lib/jambo-finance-intake
USER node

EXPOSE 3000

CMD ["node", "apps/web/server.js"]
