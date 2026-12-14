FROM node:24.22.0-bookworm-slim@sha256:a5f4366e834695d5f363b920c104953a535d3a9864d1bdf74566a0ebe01daee5 AS dependencies

WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1

# Runtime packages receive security fixes from the digest-pinned Debian base and
# are covered by the image vulnerability gate; exact apt versions would prevent
# those fixes from being selected on a rebuild.
# hadolint ignore=DL3008
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates libpcre2-8-0 openssl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json .npmrc ./
RUN npm ci

FROM dependencies AS builder

ARG CLEAN_PAY_REVISION=local
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_APP_ALIAS_ORIGINS=
ARG TURNSTILE_ENABLED=true
ARG TURNSTILE_WIDGET_ID=build-time-placeholder-site-key
ARG NEXT_PUBLIC_BRAND_NAME="Clean Pay"
ARG NEXT_PUBLIC_BRAND_LOGO_URL=/clean-pay-logo.png

COPY next.config.ts prisma.config.ts tsconfig.json ./
COPY scripts/next-command.mjs scripts/prisma-generate.mjs ./scripts/
COPY runtime/database-pool.mjs runtime/production-env-rules.mjs ./runtime/
COPY prisma ./prisma
COPY public ./public
# The logo path is baked into the image: fail the build, not production, when no
# file backs it (for example brand files left outside public/brand/).
RUN logo_path="${NEXT_PUBLIC_BRAND_LOGO_URL%%\?*}"; \
    test -f "public${logo_path}" || { \
      echo "NEXT_PUBLIC_BRAND_LOGO_URL=${NEXT_PUBLIC_BRAND_LOGO_URL}: file public${logo_path} is not in the build. Put brand files into public/brand/ (ignored by git, kept by updates)." >&2; \
      exit 1; \
    }
COPY src ./src
RUN NEXT_PUBLIC_APP_URL="${NEXT_PUBLIC_APP_URL}" \
    NEXT_PUBLIC_APP_ALIAS_ORIGINS="${NEXT_PUBLIC_APP_ALIAS_ORIGINS}" \
    CLEAN_PAY_BUILD_ID="${CLEAN_PAY_REVISION}" \
    NEXT_PUBLIC_BRAND_NAME="${NEXT_PUBLIC_BRAND_NAME}" \
    NEXT_PUBLIC_BRAND_LOGO_URL="${NEXT_PUBLIC_BRAND_LOGO_URL}" \
    TURNSTILE_ENABLED="${TURNSTILE_ENABLED}" \
    TURNSTILE_SITE_KEY="${TURNSTILE_WIDGET_ID}" \
    npm run build

FROM gcr.io/distroless/nodejs24-debian13@sha256:5fdb66b60fd1637afb585b529db7d4a3c58df77d6deecae93e6fb918844497fe AS runtime-base

WORKDIR /app
ENV PATH="/nodejs/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Existing docker run/exec and Compose command overrides continue taking
# an executable name followed by arguments, not Node arguments only.
ENTRYPOINT []

FROM runtime-base AS migration

ARG CLEAN_PAY_RELEASE=local
ARG CLEAN_PAY_REVISION=local
ARG CLEAN_PAY_PUBLIC_BUILD_CONTRACT_VERSION=local
ARG CLEAN_PAY_PUBLIC_BUILD_CONTRACT_SHA256=local

LABEL org.opencontainers.image.revision="${CLEAN_PAY_REVISION}" \
      org.opencontainers.image.version="${CLEAN_PAY_RELEASE}" \
      io.clean-pay.release="${CLEAN_PAY_RELEASE}" \
      io.clean-pay.role="migration" \
      io.clean-pay.public-build-contract-version="${CLEAN_PAY_PUBLIC_BUILD_CONTRACT_VERSION}" \
      io.clean-pay.public-build-contract-sha256="${CLEAN_PAY_PUBLIC_BUILD_CONTRACT_SHA256}"

COPY --from=dependencies --chown=1001:1001 /app/package.json /app/package-lock.json ./
COPY --from=dependencies --chown=1001:1001 /app/node_modules ./node_modules
COPY --chown=1001:1001 prisma ./prisma
COPY --chown=1001:1001 prisma.config.ts ./prisma.config.ts
COPY --chown=1001:1001 runtime/database-pool.mjs ./runtime/database-pool.mjs
COPY --chown=1001:1001 runtime/production-env-rules.mjs ./runtime/production-env-rules.mjs
COPY --chown=1001:1001 deploy/prod/deploy-log.mjs ./deploy/prod/deploy-log.mjs
COPY --chown=1001:1001 deploy/prod/database-pool.mjs ./deploy/prod/database-pool.mjs
COPY --chown=1001:1001 deploy/prod/credential-file-guard.mjs ./deploy/prod/credential-file-guard.mjs
COPY --chown=1001:1001 deploy/prod/validate-env.mjs ./deploy/prod/validate-env.mjs
COPY --chown=1001:1001 deploy/prod/production-env-rules.mjs ./deploy/prod/production-env-rules.mjs
COPY --chown=1001:1001 deploy/prod/migration-rollback-verifier.mjs ./deploy/prod/migration-rollback-verifier.mjs
COPY --chown=1001:1001 deploy/prod/database-privilege-manifest.mjs ./deploy/prod/database-privilege-manifest.mjs
COPY --chown=1001:1001 deploy/prod/database-role-provision.mjs ./deploy/prod/database-role-provision.mjs
COPY --chown=1001:1001 deploy/prod/prisma-migration-status.mjs ./deploy/prod/prisma-migration-status.mjs

COPY --chown=1001:1001 deploy/prod/start-migration.mjs ./deploy/prod/start-migration.mjs

USER 1001:1001
RUN ["/nodejs/bin/node", "-e", "const { spawnSync } = require('node:child_process'); const r = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'validate'], { stdio: 'inherit', env: { ...process.env, DATABASE_URL: 'postgresql://build:build@127.0.0.1:5432/build' } }); if (r.error) throw r.error; process.exit(r.status ?? 1)"]
CMD ["/nodejs/bin/node", "deploy/prod/start-migration.mjs"]

FROM runtime-base AS runner

ARG CLEAN_PAY_RELEASE=local
ARG CLEAN_PAY_REVISION=local
ARG CLEAN_PAY_PUBLIC_BUILD_CONTRACT_VERSION=local
ARG CLEAN_PAY_PUBLIC_BUILD_CONTRACT_SHA256=local
ARG NEXT_PUBLIC_APP_URL
ARG NEXT_PUBLIC_APP_ALIAS_ORIGINS=
ARG NEXT_PUBLIC_BRAND_NAME="Clean Pay"
ARG NEXT_PUBLIC_BRAND_LOGO_URL=/clean-pay-logo.png
ARG TURNSTILE_WIDGET_ID

LABEL org.opencontainers.image.revision="${CLEAN_PAY_REVISION}" \
      org.opencontainers.image.version="${CLEAN_PAY_RELEASE}" \
      io.clean-pay.release="${CLEAN_PAY_RELEASE}" \
      io.clean-pay.role="app" \
      io.clean-pay.public-build-contract-version="${CLEAN_PAY_PUBLIC_BUILD_CONTRACT_VERSION}" \
      io.clean-pay.public-build-contract-sha256="${CLEAN_PAY_PUBLIC_BUILD_CONTRACT_SHA256}" \
      io.clean-pay.baked-public-app-url="${NEXT_PUBLIC_APP_URL}" \
      io.clean-pay.baked-app-alias-origins="${NEXT_PUBLIC_APP_ALIAS_ORIGINS}" \
      io.clean-pay.baked-brand-name="${NEXT_PUBLIC_BRAND_NAME}" \
      io.clean-pay.baked-brand-logo-url="${NEXT_PUBLIC_BRAND_LOGO_URL}" \
      io.clean-pay.baked-turnstile-site-key="${TURNSTILE_WIDGET_ID}"

ENV CLEAN_PAY_BAKED_PUBLIC_APP_URL=${NEXT_PUBLIC_APP_URL}
ENV CLEAN_PAY_BAKED_APP_ALIAS_ORIGINS=${NEXT_PUBLIC_APP_ALIAS_ORIGINS}
ENV CLEAN_PAY_BAKED_BRAND_NAME=${NEXT_PUBLIC_BRAND_NAME}
ENV CLEAN_PAY_BAKED_BRAND_LOGO_URL=${NEXT_PUBLIC_BRAND_LOGO_URL}
ENV CLEAN_PAY_BAKED_TURNSTILE_WIDGET_ID=${TURNSTILE_WIDGET_ID}
ENV HOSTNAME=0.0.0.0
ENV PORT=4000

COPY --from=builder --chown=1001:1001 /app/.next/standalone ./
COPY --from=builder --chown=1001:1001 /app/.next/static ./.next/static
COPY --from=builder --chown=1001:1001 /app/public ./public
# The standalone server bundles this adapter, while the retention worker imports
# it directly. Copy only its runtime package pair; Prisma CLI remains migration-only.
COPY --from=builder --chown=1001:1001 /app/node_modules/@prisma/adapter-pg ./node_modules/@prisma/adapter-pg
COPY --from=builder --chown=1001:1001 /app/node_modules/@prisma/driver-adapter-utils ./node_modules/@prisma/driver-adapter-utils
COPY --from=builder --chown=1001:1001 /app/node_modules/@prisma/debug ./node_modules/@prisma/debug
COPY --from=builder --chown=1001:1001 /app/node_modules/pg ./node_modules/pg
COPY --from=builder --chown=1001:1001 /app/node_modules/pg-cloudflare ./node_modules/pg-cloudflare
COPY --from=builder --chown=1001:1001 /app/node_modules/pg-connection-string ./node_modules/pg-connection-string
COPY --from=builder --chown=1001:1001 /app/node_modules/pg-int8 ./node_modules/pg-int8
COPY --from=builder --chown=1001:1001 /app/node_modules/pg-pool ./node_modules/pg-pool
COPY --from=builder --chown=1001:1001 /app/node_modules/pg-protocol ./node_modules/pg-protocol
COPY --from=builder --chown=1001:1001 /app/node_modules/pg-types ./node_modules/pg-types
COPY --from=builder --chown=1001:1001 /app/node_modules/pgpass ./node_modules/pgpass
COPY --from=builder --chown=1001:1001 /app/node_modules/postgres-array ./node_modules/postgres-array
COPY --from=builder --chown=1001:1001 /app/node_modules/postgres-bytea ./node_modules/postgres-bytea
COPY --from=builder --chown=1001:1001 /app/node_modules/postgres-date ./node_modules/postgres-date
COPY --from=builder --chown=1001:1001 /app/node_modules/postgres-interval ./node_modules/postgres-interval
COPY --from=builder --chown=1001:1001 /app/node_modules/split2 ./node_modules/split2
COPY --from=builder --chown=1001:1001 /app/node_modules/xtend ./node_modules/xtend
COPY --chown=1001:1001 runtime/database-pool.mjs ./runtime/database-pool.mjs
COPY --chown=1001:1001 runtime/production-env-rules.mjs ./runtime/production-env-rules.mjs
COPY --chown=1001:1001 deploy/prod/application-drain-preload.cjs ./deploy/prod/application-drain-preload.cjs
COPY --chown=1001:1001 deploy/prod/start-application.mjs ./deploy/prod/start-application.mjs
COPY --chown=1001:1001 deploy/prod/deploy-log.mjs ./deploy/prod/deploy-log.mjs
COPY --chown=1001:1001 deploy/prod/database-pool.mjs ./deploy/prod/database-pool.mjs
COPY --chown=1001:1001 deploy/prod/credential-file-guard.mjs ./deploy/prod/credential-file-guard.mjs
COPY --chown=1001:1001 deploy/prod/worker-shutdown.mjs ./deploy/prod/worker-shutdown.mjs
COPY --chown=1001:1001 deploy/prod/validate-env.mjs ./deploy/prod/validate-env.mjs
COPY --chown=1001:1001 deploy/prod/production-env-rules.mjs ./deploy/prod/production-env-rules.mjs
COPY --chown=1001:1001 deploy/prod/reconcile-loop.mjs ./deploy/prod/reconcile-loop.mjs
COPY --chown=1001:1001 deploy/prod/reconciliation-batch.mjs ./deploy/prod/reconciliation-batch.mjs
COPY --chown=1001:1001 deploy/prod/reconciliation-support-handle.mjs ./deploy/prod/reconciliation-support-handle.mjs
COPY --chown=1001:1001 deploy/prod/retention-cleanup.mjs ./deploy/prod/retention-cleanup.mjs
COPY --chown=1001:1001 deploy/prod/retention-heartbeat.mjs ./deploy/prod/retention-heartbeat.mjs
COPY --chown=1001:1001 deploy/prod/retention-loop.mjs ./deploy/prod/retention-loop.mjs
COPY --chown=1001:1001 deploy/prod/payment-retention-hold.mjs ./deploy/prod/payment-retention-hold.mjs
COPY --chown=1001:1001 deploy/prod/payment-retention-hold-command.mjs ./deploy/prod/payment-retention-hold-command.mjs
COPY --chown=1001:1001 deploy/prod/encryption-rewrap.mjs ./deploy/prod/encryption-rewrap.mjs
COPY --chown=1001:1001 deploy/prod/encryption-rewrap-command.mjs ./deploy/prod/encryption-rewrap-command.mjs

USER 1001:1001

EXPOSE 4000

CMD ["/nodejs/bin/node", "deploy/prod/start-application.mjs"]
