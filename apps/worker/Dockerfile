ARG NODE_IMAGE=node:24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

FROM ${NODE_IMAGE} AS pnpm
RUN --mount=type=bind,source=apps/web/scripts,target=/pnpm-input sh /pnpm-input/install-linux-pnpm.sh

FROM ${NODE_IMAGE} AS base

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libatomic1 \
    && rm -rf /var/lib/apt/lists/*

FROM base AS build

WORKDIR /app
ENV PNPM_HOME=/pnpm
ENV PATH="/opt/pnpm:/pnpm/bin:$PATH"
COPY --from=pnpm /opt/pnpm /opt/pnpm

RUN test "$(node --version)" = "v24.22.1" \
    && test "$(pnpm --version)" = "12.18.0"

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/
COPY apps/worker/package.json ./apps/worker/
COPY packages/mail/package.json ./packages/mail/
COPY packages/case-mailbox/package.json ./packages/case-mailbox/
RUN pnpm --filter @jambo-finance/worker... install --frozen-lockfile --no-runtime

COPY apps/worker/ ./apps/worker/
COPY packages/mail/ ./packages/mail/
COPY packages/case-mailbox/ ./packages/case-mailbox/
RUN pnpm --filter @jambo-finance/worker... build \
    && pnpm --filter @jambo-finance/worker deploy --prod --legacy --offline --no-runtime /deploy

FROM base AS runtime

WORKDIR /app
ENV NODE_ENV=production

COPY --from=build --chown=node:node /deploy ./
COPY --chown=node:node infrastructure/check-mail-worker.mjs ./
COPY --from=build --chown=node:node /app/packages/mail/dist/wake.js /app/packages/mail/dist/config.js /app/packages/mail/package.json ./mail-wake/

# Either service may be first to mount the private Case notice volume.
RUN install -d -m 0700 -o node -g node /run/jambo-finance-mail /run/jambo-finance-case-notice
USER node

CMD ["node", "dist/main.js"]
