ARG NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

# Source of the project's pinned package manager.
FROM ghcr.io/pnpm/pnpm:12.18.0@sha256:41c39d1c734b0a810669c07587888aa7dbe9ef9b4c8e98b346b3654f7b269b6d AS pnpm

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

COPY apps/web/ ./apps/web/
COPY packages/mail/ ./packages/mail/
COPY packages/case-mailbox/ ./packages/case-mailbox/

RUN pnpm --filter @jambo-finance/mail build
RUN pnpm --filter @jambo-finance/case-mailbox build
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
COPY --chown=node:node apps/web/scripts/check-runtime.mjs ./apps/web/check-runtime.mjs
COPY --chown=node:node infrastructure/check-mail-worker.mjs ./
COPY --from=build --chown=node:node /app/packages/mail/dist/wake.js /app/packages/mail/dist/config.js /app/packages/mail/package.json ./mail-wake/

USER node

EXPOSE 3000

CMD ["node", "apps/web/server.js"]
